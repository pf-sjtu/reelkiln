"""在隔离的原生 Windows ARM64 Python 中验收真实 gRPC 与 PostgreSQL。

先安装待测 wheel；--sdk 仅供服务器和 openssl 子进程使用，不加入 Python DLL 搜索路径。
不读取 .env、不连接外部数据库、不安装 Windows 服务。结果只证明列出的路径。
"""
from __future__ import annotations
import argparse
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
import hashlib
import importlib.util
from importlib import metadata
import io
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import sysconfig
import tempfile
import time
import traceback
import uuid
import ctypes
import faulthandler
sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def machine(path: Path) -> str:
    with path.open("rb") as file:
        if file.read(2) != b"MZ":
            raise ValueError("不是 PE 文件：" + str(path))
        file.seek(0x3C)
        offset = struct.unpack("<I", file.read(4))[0]
        file.seek(offset)
        if file.read(4) != b"PE\0\0":
            raise ValueError("PE 签名错误：" + str(path))
        return hex(struct.unpack("<H", file.read(2))[0])


def execute(args, *, env, timeout=30):
    # Windows 子进程可能把管道继承给后代；使用普通日志文件，避免 communicate 等待后代 EOF。
    log_root = Path(env["_REELKILN_PROBE_LOG_DIR"])
    log_root.mkdir(parents=True, exist_ok=True)
    stem = Path(str(args[0])).stem + "-" + uuid.uuid4().hex[:8]
    stdout_path = log_root / (stem + ".stdout.log")
    stderr_path = log_root / (stem + ".stderr.log")
    with stdout_path.open("wb") as out, stderr_path.open("wb") as err:
        process = subprocess.Popen([str(a) for a in args], env=env, stdin=subprocess.DEVNULL,
                                   stdout=out, stderr=err)
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            # 仅终止刚创建且持有句柄的本次子进程树，不按进程名称批量终止。
            subprocess.run(["taskkill.exe", "/PID", str(process.pid), "/T", "/F"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
            process.wait(timeout=5)
            raise RuntimeError(Path(str(args[0])).name + " 超时；日志 " + str(log_root))
    stdout = stdout_path.read_text(encoding="utf-8", errors="replace")
    stderr = stderr_path.read_text(encoding="utf-8", errors="replace")
    if process.returncode:
        raise RuntimeError(Path(str(args[0])).name + " 失败：" + stderr[-2000:] + stdout[-1000:])
    return stdout


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sdk", type=Path, required=True)
    parser.add_argument("--grpc-only", action="store_true")
    parser.add_argument("--test-default-gss", action="store_true", help="另在受限子进程核对默认GSS偏好，不改TLS证书校验")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--work-root", type=Path, required=True)
    options = parser.parse_args()
    faulthandler.dump_traceback_later(20, repeat=False)
    sdk = options.sdk.resolve()
    options.work_root.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="native-services-", dir=options.work_root.resolve()))
    report = {"python": sys.version.split()[0], "platform": sysconfig.get_platform(),
              "security_audit_performed": False, "redistribution_approval_performed": False,
              "scope": "干净目标 venv 的实际 RPC/TLS/流式调用及临时本地数据库；非完整引擎验收。", "checks": {}, "ok": False}
    report["phase"] = "grpc-only" if options.grpc_only else "grpc-and-postgres"
    checks = report["checks"]
    def checkpoint():
        options.output.parent.mkdir(parents=True, exist_ok=True)
        options.output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    server = None
    pool = None
    connection = None
    data = work / "pgdata"
    logfile = work / "postgres.log"
    # 服务器子进程可用 SDK，但目标 Python/扩展只能使用 wheel 自带 DLL。
    for key in list(os.environ):
        if key.upper().startswith("PG") or key.upper() in {"OPENSSL_CONF", "SSL_CERT_FILE", "SSL_CERT_DIR"}:
            os.environ.pop(key, None)
    os.environ["PATH"] = os.pathsep.join(p for p in os.environ.get("PATH", "").split(os.pathsep)
                                           if str(sdk).lower() not in p.lower())
    if sys.platform == "win32":
        ctypes.windll.kernel32.SetErrorMode(0x0001 | 0x0002 | 0x8000)
    child_env = dict(os.environ)
    child_env["_REELKILN_PROBE_LOG_DIR"] = str(work / "process-logs")
    child_env["PATH"] = str(sdk / "Library/bin") + os.pathsep + os.environ.get("PATH", "")
    try:
        assert report["platform"] == "win-arm64", report["platform"]
        assert machine(Path(sys.executable)) == "0xaa64"
        import grpc
        import psycopg2
        from psycopg2 import extras, sql
        from psycopg2.pool import SimpleConnectionPool
        for name in ["grpcio", "psycopg2-binary"]:
            dist = metadata.distribution(name)
            binaries = []
            for item in dist.files or []:
                if str(item).lower().endswith((".pyd", ".dll")):
                    path = Path(dist.locate_file(item))
                    arch = machine(path)
                    assert arch == "0xaa64", (str(item), arch)
                    binaries.append({"path": str(item), "machine": arch})
            checks[name] = {"version": dist.version, "imported": True, "binaries": binaries}
        print("原生 wheel 导入及全部自带 PE 架构通过", flush=True)
        server_bin = sdk / "Library/bin"
        checks["server_executables"] = {name: machine(server_bin / name) for name in
                                          ["openssl.exe", "initdb.exe", "postgres.exe", "pg_ctl.exe"]}
        assert set(checks["server_executables"].values()) == {"0xaa64"}
        cert = work / "server.crt"
        key = work / "server.key"
        openssl_config = work / "openssl.cnf"
        openssl_config.write_text("[req]\ndistinguished_name = req_dn\nprompt = no\n[req_dn]\nCN = localhost\n", encoding="utf-8")
        execute([server_bin / "openssl.exe", "req", "-config", openssl_config, "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                 "-keyout", key, "-out", cert, "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], env=child_env)
        cert_bytes = cert.read_bytes()
        with ThreadPoolExecutor(max_workers=3) as executor:
            server = grpc.server(executor)
            def slow(request, context):
                time.sleep(0.2)
                return request
            handlers = {
                "Echo": grpc.unary_unary_rpc_method_handler(lambda request, context: request),
                "Stream": grpc.unary_stream_rpc_method_handler(lambda request, context: iter([request + b":0", request + b":1"])),
                "Slow": grpc.unary_unary_rpc_method_handler(slow),
            }
            server.add_generic_rpc_handlers((grpc.method_handlers_generic_handler("reelkiln.Native", handlers),))
            port = server.add_insecure_port("127.0.0.1:0")
            tls_port = server.add_secure_port("127.0.0.1:0", grpc.ssl_server_credentials(((key.read_bytes(), cert_bytes),)))
            assert port and tls_port
            server.start()
            with grpc.insecure_channel(f"127.0.0.1:{port}") as channel:
                payload = "原生 ARM64 回显".encode()
                assert channel.unary_unary("/reelkiln.Native/Echo")(payload, timeout=5) == payload
                assert list(channel.unary_stream("/reelkiln.Native/Stream")(b"arm64", timeout=5)) == [b"arm64:0", b"arm64:1"]
                try:
                    channel.unary_unary("/reelkiln.Native/Slow")(b"deadline", timeout=0.03)
                    raise AssertionError("超时调用不应成功")
                except grpc.RpcError as error:
                    assert error.code() == grpc.StatusCode.DEADLINE_EXCEEDED
            with grpc.secure_channel(f"localhost:{tls_port}", grpc.ssl_channel_credentials(root_certificates=cert_bytes)) as channel:
                assert channel.unary_unary("/reelkiln.Native/Echo")(b"tls-native", timeout=5) == b"tls-native"
            server.stop(0).wait(timeout=5)
            server = None
        checks["grpc_functional"] = {"unary": True, "server_streaming": True, "deadline": True, "tls_verified": True}
        print("gRPC 真实回显、流式、deadline 与 TLS 通过", flush=True)
        checkpoint()
        if not options.grpc_only:
            print("开始隔离数据库初始化", flush=True)
            report["postgres_stage"] = "initdb"
            checkpoint()
            password = secrets.token_urlsafe(24)
            password_file = work / "temporary-password.txt"
            password_file.write_text(password, encoding="utf-8")
            execute([server_bin / "initdb.exe", "-D", data, "-U", "reelkiln_probe", "--auth-local=trust",
                     "--auth-host=scram-sha-256", "--pwfile", password_file, "--locale=C", "--encoding=UTF8"], env=child_env, timeout=40)
            password_file.unlink()
            shutil.copyfile(cert, data / "server.crt")
            shutil.copyfile(key, data / "server.key")
            with (data / "postgresql.conf").open("a", encoding="utf-8") as file:
                file.write("\nssl = on\nshared_buffers = '16MB'\nmax_connections = 10\n")
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
                port = probe.getsockname()[1]
            execute([server_bin / "pg_ctl.exe", "-D", data, "-l", logfile, "-o", f"-h 127.0.0.1 -p {port}",
                     "-w", "-t", "20", "start"], env=child_env, timeout=25)
            print("临时数据库已启动，开始 TLS/SCRAM 连接", flush=True)
            report["postgres_stage"] = "tls_connect"
            checkpoint()
            connect_options = {"host": "localhost", "port": port, "user": "reelkiln_probe", "password": password,
                               "dbname": "postgres", "connect_timeout": 5, "sslmode": "verify-full", "sslrootcert": str(cert),
                               "gssencmode": "disable", "options": "-c statement_timeout=5000"}
            connection = psycopg2.connect(**connect_options)
            print("TLS/SCRAM 连接完成，开始 SQL 验证", flush=True)
            assert connection.info.ssl_in_use
            with connection, connection.cursor(cursor_factory=extras.RealDictCursor) as cursor:
                cursor.execute("CREATE TABLE native_probe (id integer PRIMARY KEY, name text, payload jsonb, amount numeric)")
                extras.execute_values(cursor, "INSERT INTO native_probe VALUES %s", [
                    (1, "原生 ARM64", extras.Json({"kind": "native", "n": 3}), Decimal("3.25")),
                    (2, "回滚测试", extras.Json({"kind": "second"}), Decimal("9.50")),
                ])
                cursor.execute(sql.SQL("SELECT * FROM {} WHERE id = %s").format(sql.Identifier("native_probe")), (1,))
                row = cursor.fetchone()
                assert row["name"] == "原生 ARM64" and row["payload"] == {"kind": "native", "n": 3} and row["amount"] == Decimal("3.25")
            with connection.cursor() as cursor:
                cursor.execute("DELETE FROM native_probe WHERE id = %s", (1,))
            connection.rollback()
            with connection.cursor() as cursor:
                cursor.execute("SELECT count(*) FROM native_probe")
                assert cursor.fetchone()[0] == 2
                export = io.StringIO()
                cursor.copy_expert("COPY native_probe TO STDOUT WITH CSV", export)
                assert len(export.getvalue().splitlines()) == 2
            connection.commit()
            blob = connection.lobject(0, "wb")
            oid = blob.oid
            blob.write(b"\x00native-arm64\xff")
            blob.close()
            blob = connection.lobject(oid, "rb")
            assert blob.read() == b"\x00native-arm64\xff"
            blob.unlink()
            blob.close()
            connection.commit()
            pool = SimpleConnectionPool(1, 2, **connect_options)
            borrowed = pool.getconn()
            with borrowed.cursor() as cursor:
                cursor.execute("SELECT version(), 1 + 1")
                version, answer = cursor.fetchone()
                assert answer == 2
            pool.putconn(borrowed)
            checks["postgres_functional"] = {"server_version": version, "libpq_version": psycopg2.__libpq_version__,
                                             "tls_verify_full": True, "scram_auth": True, "parameters_unicode_json_decimal": True,
                                             "transaction_rollback": True, "copy": True, "large_object": True, "connection_pool": True}
            print("PostgreSQL 真实 TLS/SCRAM、SQL、事务、COPY、large object 与连接池通过", flush=True)
            if options.test_default_gss:
                client_env = dict(os.environ)
                client_env["_REELKILN_NATIVE_PROBE_PASSWORD"] = password
                result = subprocess.run([sys.executable, "-I", str(Path(__file__).with_name("native_pg_default_client.py")),
                                         "--port", str(port), "--cert", str(cert), "--sdk", str(sdk)],
                                        env=client_env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=12)
                if result.returncode:
                    raise RuntimeError(f"默认GSS偏好子探针失败（exit={result.returncode}, hex={result.returncode & 0xffffffff:#x}）：" + result.stderr[-1800:] + result.stdout[-1000:])
                checks["postgres_default_gss_preference"] = json.loads(result.stdout)
                assert checks["postgres_default_gss_preference"]["ok"]
                print("库原生默认GSS配置 " + checks["postgres_default_gss_preference"]["gssencmode"] + " + TLS/SCRAM 连接通过", flush=True)
        evidence_spec = importlib.util.spec_from_file_location("native_runtime_evidence", Path(__file__).with_name("native_runtime_evidence.py"))
        evidence_module = importlib.util.module_from_spec(evidence_spec)
        evidence_spec.loader.exec_module(evidence_module)
        report["runtime"] = evidence_module.verified_native_runtime(["grpcio", "psycopg2-binary"], [sdk])
        report["authentication_scope"] = "TLS verify-full + SCRAM；GSS显式disable，默认/GSS未由此证明"
        report["ok"] = True
        faulthandler.cancel_dump_traceback_later()
    except BaseException as error:
        report["ok"] = False
        report["error"] = type(error).__name__ + ": " + str(error)
        traceback.print_exc()
    finally:
        if pool:
            pool.closeall()
        if connection:
            connection.close()
        if server:
            server.stop(0).wait(timeout=5)
        try:
            if (data / "postmaster.pid").exists():
                execute([sdk / "Library/bin/pg_ctl.exe", "-D", data, "-m", "fast", "-w", "-t", "15", "stop"], env=child_env, timeout=20)
            report["isolated_server_stopped"] = not (data / "postmaster.pid").exists()
        except Exception as error:
            report["cleanup_error"] = str(error)
            report["ok"] = False
        if logfile.exists():
            report["server_log_tail"] = logfile.read_text(encoding="utf-8", errors="replace")[-1500:]
        if report.get("ok") and report.get("isolated_server_stopped"):
            shutil.rmtree(work)
            report["temporary_cluster_removed"] = True
        else:
            report["diagnostic_work_directory"] = str(work)
        options.output.parent.mkdir(parents=True, exist_ok=True)
        options.output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
