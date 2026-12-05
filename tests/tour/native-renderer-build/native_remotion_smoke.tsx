import React from 'react';
import {AbsoluteFill,Composition,OffthreadVideo,registerRoot,staticFile,useCurrentFrame} from 'remotion';
const NativeScene:React.FC=()=>{
  const frame=useCurrentFrame();
  return <AbsoluteFill style={{backgroundColor:'#112233'}}>
    <OffthreadVideo src={staticFile('sample.mp4')} style={{width:'100%',height:'100%'}} volume={0.3}/>
    <div style={{position:'absolute',left:16,top:18,color:'white',fontSize:22,fontFamily:'Arial',transform:`translateX(${frame}px)`}}>ARM64 Native {frame}</div>
  </AbsoluteFill>;
};
const Root:React.FC=()=> <Composition id="NativeSmoke" component={NativeScene} durationInFrames={12} fps={12} width={320} height={180}/>;
registerRoot(Root);
