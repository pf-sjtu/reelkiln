// 必须先于 real-backend 等模块加载，避免模块级缓存读取到旧环境变量。
import { resolve } from "node:path";
import { loadLocalEnv } from "../shared/local-env";

loadLocalEnv({ appRoot: resolve(__dirname, "../.."), packaged: /[\\/]app\.asar(?:[\\/]|$)/.test(__dirname) });
