import type { VisualizerRenderContext, MusicAudioSim } from "./musicVisualizerEngine";

const vertex = `#version 300 es
void main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(p*2.-1.,0.,1.);}`;
const fragment = `#version 300 es
precision highp float;
uniform vec2 res,film;
uniform float time,tilt,kick,power,flow;
uniform bool light;
uniform sampler2D grains;
out vec4 color;
float noise(vec2 p){return texture(grains,p/256.).r;}
float cloud(vec2 p){
  return noise(p)*.48+noise(p*2.07+13.4)*.26+noise(p*4.18)*.15+noise(p*8.47)*.075+noise(p*17.1)*.035;
}
float sq(float x){return x*x;}
float hash(vec2 p){vec3 v=fract(p.xyx*vec3(.1031,.1030,.0973));v+=dot(v,v.yzx+33.33);return fract((v.x+v.y)*v.z);}
vec2 floatDust(vec2 pos,float amount,float depth,float seed){
  float t=time*(.29+.16*depth)+seed;
  float a=t+pos.x*.38+pos.y*.28;
  float b=.64*t-pos.y*.39+pos.x*.21+seed;
  vec2 current=vec2(.46*sin(a)+.26*cos(b),.67*cos(b)+.24*sin(a*.79));
  return pos+amount*depth*(current+vec2(.43*sin(t*.39),.86*sin(t*.53+seed)));
}
float stars(vec2 uv,float scale,float cut){
  vec2 cell=floor(uv*scale), p=fract(uv*scale);
  float m=hash(cell+34.32);
  vec2 delta=(p-.12-.76*vec2(hash(cell+5.22),hash(cell-28.4)))/scale;
  float size=.010+.017*pow(m,18.);
  float shine=(.75+.25*sin(time*1.25+612.*m))*smoothstep(cut,1.,m);
  float z=dot(delta,delta)/(size*size);
  return shine*(exp(-z)+.13*exp(-z*.088)+smoothstep(.989,1.,m)*.45*exp(-abs(delta.x*delta.y)*4400.-z*.025));
}
vec3 pearl(vec3 sky,vec2 uv,float scale,float offset){
  vec2 cell=floor(uv*scale);
  float seed=hash(cell+offset);
  vec2 delta=(fract(uv*scale)-.25-.5*vec2(hash(cell+3.4),hash(cell-71.2)))/scale;
  float twinkle=.78+.22*sin(time*1.91+seed*147.);
  float mag=smoothstep(.69,1.,seed)*twinkle;
  vec2 p=delta*scale/(.052+.077*mag);
  float d=dot(p,p);
  float halo=exp(-d*.57)+.22*exp(-2.7*d);
  vec3 tint=mix(vec3(.19,.45,1.),vec3(1.,.52,.11),smoothstep(.25,.82,hash(cell-7.6)));
  sky=mix(sky,tint,min(1.,.36*mag*halo));
  float star=exp(-d*10.)+exp(-abs(p.x*p.y)*34.-d*.42)*.95;
  return mix(sky,vec3(1.),min(1.,star*mag*1.9));
}
vec3 alloy(vec2 p,float l,float r){
  float z=sqrt(max(0.,1.-dot(p,p)));
  vec3 sphere=vec3(p,z);
  float t=time*.25;
  float lat=p.y+.18*p.x+.09*sin(3.*p.x+t)+.12*z;
  float wave=sin(8.*lat-4.7*film.x+t+film.y*1.7);
  float wave2=sin(10.*z-5.*film.x-2.*film.y+.85*p.x);
  vec3 perturb=vec3(.024*cos(5.*p.y+t+film.y*2.)+.053*film.y*p.x,
      (.028+.044*film.x)*wave+.041*wave2*film.y+.064*film.y,0.);
  vec3 n=normalize(sphere+z*(perturb-sphere*dot(sphere,perturb)));
  vec3 R=reflect(vec3(0.,0.,-1.),n);
  float h=R.y+.095*R.x+.09*sin(2.7*R.x+t)+.09*film.x+.11*film.y;
  float edge=pow(1.-z,2.8);
  float top=1.-smoothstep(-.55,.03,h);
  float reflected=smoothstep(.15,.96,h);
  float value=.21+.52*top+.33*reflected+.14*z-.16*p.y;
  value+=.135*exp(-sq((h+.32)*5.8))-.11*exp(-sq((h-.04)*5.));
  float strip=exp(-sq(3.9*(R.x*.65+R.y*.25+.4*R.z+.035*sin(t))));
  vec3 metal=vec3(.91,.96,1.)*value+strip*.12;
  vec3 base=light?metal:metal*metal*.103+vec3(.006,.009,.018);
  float left=exp(-sq((R.x+.81)*2.9)-sq((h+.22)*1.85));
  float right=exp(-sq((R.x-.78)*2.86)-sq((h-.08)*2.1));
  vec3 shine=vec3(.15,.48,1.)*left*(.42+.18*l)+vec3(1.,.37,.082)*right*(.4+.19*r);
  float glint=exp(-sq((h+.22+.16*film.y)*15.));
  base+=glint*vec3(.11,.135,.15)*(.45+.5*film.x);
  float spec=pow(max(0.,dot(n,normalize(vec3(-.41+.06*sin(t),-.51,.82)))),24.);
  float rim=pow(1.-z,1.65);
  return base*(1.-.54*edge)+shine*(light?.26:.39)+spec*(light?.19:.105)+rim*mix(vec3(.3,.61,1.),vec3(1.,.52,.18),p.x*.5+.5)*.68;
}
float eddies(float lr,float a,float speed,float epoch,float dt){
  float p=a-speed*dt;
  vec2 pos=vec2(cos(p),sin(p));
  float swirl=noise(pos*1.85+vec2(lr*3.2,epoch*5.2));
  float u=lr*9.8+.46*swirl;
  float flow=noise(vec2(u+cos(p)*.37,1.3*sin(p)+epoch*3.1));
  float cells=noise(vec2(u*2.1+.19*sin(a),1.8*cos(p)+epoch*8.));
  float fine=noise(vec2(u*4.6+swirl,1.7*sin(p*2.)+epoch*4.3));
  return .14+.52*flow+.27*cells+.09*fine+.18*swirl;
}
float emissivity(float r,float a){
  float lr=log(r);
  float speed=2.75*pow(1.85/r,1.13);
  float e=floor(flow*.78),f=fract(flow*.78);
  float density=mix(eddies(lr,a,speed,e,f/.78),eddies(lr,a,speed,e+1.,(f-1.)/.78),smoothstep(.0,1.,f));
  float lane=floor(lr*8.);
  float head=a-flow*(.46+2.4*exp(-lane*.12));
  float head2=a-flow*(.46+2.4*exp(-(lane+1.)*.12));
  float k1=cos(5.*head+lane*3.4+.52*sin(9.*head+lane));
  float k2=cos(5.*head2+(lane+1.)*3.4+.52*sin(9.*head2+lane));
  float wave=mix(k1,k2,smoothstep(.0,1.,fract(lr*8.)));
  float swirl=cloud(vec2(lr*17.+sin(a*5.-flow*2.)*.42,3.*sin(a-flow*.9)+flow*.4));
  density*=.58+.71*swirl+.32*wave+.46*pow(max(wave,0.),6.);
  float beam=pow(1.-.25*cos(a)*sqrt(1.85/r),2.);
  float temp=pow(2./r,1.14)*smoothstep(1.65,2.42,r)*(1.-smoothstep(8.,15.,r));
  return 2.6*density*density*temp*beam;
}
vec3 radiation(float e){
  e=max(0.,e);
  return vec3(1.-exp(-e*2.65),1.-exp(-e*e*.47),1.-exp(-e*e*e*.025));
}
vec3 orbit(vec2 q,vec2 v){
  float x=q.x, y=q.y, d=length(q);
  float ax=abs(x),ay=abs(y);
  float lo=ax,hi=max(16.,ax+.001);
  for(int i=0;i<11;i++){
    float r=(hi+lo)*.5;
    float depth=sqrt(max(0.,r*r-x*x));
    float deflection=(1.14+.052*r)*exp(-x*x/(1.8+.59*r));
    float height=depth*(.070+deflection/max(.01,r));
    if(height<ay)lo=r;else hi=r;
  }
  float radius=(lo+hi)*.5;
  float theta=-acos(clamp(x/radius,-1.,1.));
  float rear=emissivity(radius,theta)*smoothstep(-.08,.02,-y);
  float nearR=length(vec2(x,y/.070));
  float front=emissivity(max(nearR,1.62),atan(ay,x*.070))*smoothstep(-.07,.03,y);
  float center=1.02+.045*smoothstep(0.,.8,abs(y));
  float ghost=exp(-abs(d-center)*16.)*(.14+.17*noise(vec2(atan(y,x)*3.,time*.35)));
  float ring=exp(-abs(d-1.)*95.)*(.56-.24*x);
  float close=exp(-sq((ay-.064)/.15))*smoothstep(1.2,2.75,ax)*exp(-ax*.23);
  float secondary=exp(-abs(d-1.15)*14.)*smoothstep(.03,.8,y)*(.31-.11*x);
  float haze=cloud(vec2(x*.95-time*.25,y*3.+.6*sin(x-time*.4)));
  float glow=(exp(-abs(y)*1.68-.085*x*x)*.28+.19*exp(-abs(d-1.5)*2.))*(.24+1.55*haze);
  float bridge=exp(-sq((y-.13)/.085)-.15*x*x)*.23;
  float trails=0.;
  for(int i=0;i<6;i++){
    float j=float(i);
    float rr=2.45+j*1.19;
    float phi=flow*2.15*pow(2.45/rr,1.12)+j*4.31;
    float da=atan(sin(atan(ay,x*.070)-phi),cos(atan(ay,x*.070)-phi));
    float tail=exp(-sq(da/(da<0.?.52:.13)));
    float body=exp(-sq((nearR-rr+.48*da)/.38));
    trails+=body*tail*smoothstep(.01,.15,y)*1.95;
    float arc=atan(sin(theta-phi),cos(theta-phi));
    trails+=exp(-sq((radius-rr+.48*arc)/.47)-sq(arc/(arc<0.?.45:.16)))*smoothstep(.04,.19,-y)*1.6;
  }
  float e=trails+mix(rear,front,smoothstep(-.055,.055,y))+bridge+ghost+ring+secondary+close*.36+glow*smoothstep(.96,1.2,d);
  e*=.94+.12*kick;
  float side=smoothstep(-1.6,1.6,x+.18*sin(y*3.+time*.31));
  vec3 deep=mix(vec3(.063,.17,.94),vec3(1.,.093,.038),side);
  vec3 vivid=mix(vec3(.12,.68,1.),vec3(1.,.55,.085),side);
  vec3 hot=mix(vec3(.67,.94,1.),vec3(1.,.902,.55),side);
  float blend=exp(-x*x*.54);
  deep+=vec3(.25,.0,.35)*blend;
  vec3 sky=light?vec3(.983,.987,1.):vec3(.009,.008,.047);
  vec2 frame=2.*gl_FragCoord.xy/res-1.;
  float feather=smoothstep(.18,1.04,length(frame*vec2(1.,.74)));
  feather*=feather;
  vec2 skyPos=(gl_FragCoord.xy-res*.5)*vec2(1.,-1.)/min(res.x*.1,res.y*.175);
  vec2 nearby=floatDust(skyPos,feather,1.,1.7);
  vec2 distant=floatDust(skyPos,feather,.38,4.1);
  float st=stars(nearby,2.52,.73)+.74*stars(distant+71.,4.86,.88);
  if(light){
    sky=mix(vec3(.84,.897,.996),vec3(1.,.936,.877),smoothstep(-7.,7.,x));
    sky+=.05*cloud(v*.58);
    sky=pearl(sky,floatDust(skyPos,feather,1.25,6.3),1.13,5.1);
    sky=pearl(sky,distant+17.,2.18,3.5);
    sky+=vec3(.3,.32,.35)*st;
  }else sky+=st*vec3(.82,.88,1.35);
  vec3 tint=mix(vec3(.19,.19,.83),vec3(.94,.12,.43),side);
  float mist=exp(-.07*x*x-.54*y*y)*(.08+.45*haze*haze);
  sky=light?mix(sky,tint,mist*.69):sky+tint*mist;
  float leftLight=.5+.46*emissivity(2.42,-2.67);
  float rightLight=.55+.72*emissivity(2.62,-.48);
  vec3 core=alloy(q,leftLight,rightLight);
  vec3 base=mix(core,sky,smoothstep(.988,1.018,d));
  float inside=1.-smoothstep(.96,1.01,d);
  float strength=(e+.09*sqrt(e))*(1.+.13*kick);
  vec3 bright=mix(deep,vivid,smoothstep(.22,1.45,strength));
  bright=mix(bright,hot,smoothstep(1.22,2.72,strength));
  bright=mix(bright,vec3(1.),smoothstep(2.15,4.4,strength));
  vec3 col=base+bright*(1.-exp(-strength*1.3))+.2*hot*smoothstep(1.,3.,strength);
  if(light){
    vec3 pigment=mix(vec3(.012,.26,.76),vec3(.99,.315,.018),side);
    vec3 paint=mix(pigment,bright,smoothstep(.59,1.72,strength));
    col=mix(base,paint,1.-exp(-3.4*strength));
  }
  float horizon=exp(-abs(d-1.)*68.);
  col+=hot*horizon*.51;
  return col;
}
void main(){
  float radius=min(res.x*.1,res.y*.175)*1.27;
  vec2 v=(gl_FragCoord.xy-res*.5)*vec2(1.,-1.)/radius;
  float dl=length(v);
  v/=1.+power*max(0.,exp(-dl*dl/6.8)-.012);
  vec2 q=mat2(cos(tilt),-sin(tilt),sin(tilt),cos(tilt))*v;
  q.x=sign(q.x)*(min(abs(q.x),1.1)+max(0.,abs(q.x)-1.1)/1.84);
  color=vec4(orbit(q,v),1.);
}`;

function createRenderer() {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, depth: false });
  if (!gl) return null;
  const prog = gl.createProgram();
  if (!prog) return null;
  for (const [kind, src] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(kind);
    if (!shader) return null;
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    gl.attachShader(prog, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
  gl.useProgram(prog);
  let seed = 1847;
  const tex = Uint8Array.from({ length: 65536 }, () => {
    seed = (seed * 16807) % 2147483647;
    return seed % 256;
  });
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 256, 256, 0, gl.RED, gl.UNSIGNED_BYTE, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);

  const uniform = (name: string) => gl.getUniformLocation(prog, name);
  const res = uniform("res"),
    film = uniform("film"),
    light = uniform("light"),
    flow = uniform("flow"),
    time = uniform("time"),
    tilt = uniform("tilt"),
    kick = uniform("kick"),
    power = uniform("power");
  return ({ ctx, width, height, isDark, sim }: VisualizerRenderContext) => {
    if (gl.isContextLost()) return false;
    const w = ctx.canvas.width,
      h = ctx.canvas.height;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    gl.viewport(0, 0, w, h);
    gl.uniform2f(res, w, h);
    gl.uniform2f(film, sim.filmHeight, sim.filmLag);
    gl.uniform1i(light, isDark ? 0 : 1);
    gl.uniform1f(time, sim.simTime);
    gl.uniform1f(flow, sim.gasPhase);
    gl.uniform1f(kick, sim.response?.horizonPulse ?? sim.beatPulse);
    gl.uniform1f(power, sim.lensPower);
    gl.uniform1f(tilt, (Math.PI / 10) * Math.sin((sim.simTime * Math.PI) / 80 - 0.77));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    ctx.save();
    ctx.globalAlpha *= 0.16 + 0.84 * sim.playMix;
    ctx.drawImage(canvas, 0, 0, width, height);
    ctx.restore();
    return true;
  };
}

const renderers = new WeakMap<MusicAudioSim, ReturnType<typeof createRenderer>>();
export function renderEventHorizon(scene: VisualizerRenderContext) {
  if (typeof document === "undefined" || !scene.ctx.canvas) return false;
  if (!renderers.has(scene.sim)) renderers.set(scene.sim, createRenderer());
  const render = renderers.get(scene.sim);
  if (!render) return false;
  if (render(scene)) return true;
  renderers.delete(scene.sim);
  return false;
}
