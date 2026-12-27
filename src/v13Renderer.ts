// Narrow GLB profile emitted by scripts/v13/export_v13.py. One indexed mesh,
// tightly packed float attributes and ushort indices, no external resources.
interface Model {
  extras: { head?: number[] };
  bufferViews: { byteOffset: number }[];
  accessors: { bufferView: number; count: number; min: number[]; max: number[] }[];
  meshes: { primitives: { attributes: { POSITION: number; NORMAL: number }; indices: number; material: number }[] }[];
  materials: { name: string; pbrMetallicRoughness: { baseColorFactor: number[] } }[];
}

async function load(file: string, signal: AbortSignal) {
  const response = await fetch(`/v13/${file}.glb`, { signal });
  if (!response.ok) throw Error(file);
  const bytes = await response.arrayBuffer();
  const header = new DataView(bytes);
  if (header.getUint32(0, true) !== 0x46546c67 || header.getUint32(8, true) !== bytes.byteLength) throw Error(file);
  const length = header.getUint32(12, true);
  const model: Model = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, length)));
  return { model, data: new Uint8Array(bytes, 28 + length) };
}

const vertex = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
uniform mat4 local;
uniform vec3 center;
uniform float yaw, scale;
out vec3 n, point;
void main(){
  float c=cos(yaw), s=sin(yaw);
  mat3 turn=mat3(c,0,-s, 0,1,0, s,0,c);
  point=position;
  n=turn*mat3(local)*normal;
  vec3 v=turn*((local*vec4(position,1.)).xyz-center);
  gl_Position=vec4(v.xy*scale,-v.z*.55,1.);
}`;
const fragment = `#version 300 es
precision highp float;
in vec3 n, point;
uniform vec4 color;
out vec4 pixel;
void main(){
  vec3 N=normalize(n);
  float light=.57+.48*max(0.,dot(N,normalize(vec3(-.4,.8,.6))));
  float grain=fract(sin(dot(floor(point*430.),vec3(12.98,78.23,37.7)))*43758.54);
  float pile=color.a*(.14*pow(1.-abs(N.z),3.)+.08*(grain-.5));
  pixel=vec4(pow(color.rgb*(light+pile),vec3(.4545)),1.);
}`;

export async function preparePet(canvas: HTMLCanvasElement, pose: string, expression: string, signal: AbortSignal) {
  const parts = await Promise.all([load(pose, signal), load(expression, signal)]);
  if (signal.aborted) return;
  const gl = canvas.getContext("webgl2", { alpha: true, antialias: true });
  if (!gl) throw Error("WebGL2");
  signal.addEventListener("abort", () => gl.getExtension("WEBGL_lose_context")?.loseContext(), { once: true });
  const program = gl.createProgram()!;
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader) ?? "");
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program) ?? "");
  gl.useProgram(program);
  gl.enable(gl.DEPTH_TEST);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const low = [Infinity, Infinity, Infinity], high = low.map(v => -v);
  const draws = parts.flatMap(({ model, data }, index) => {
    const offset = (id: number) => model.bufferViews[model.accessors[id].bufferView].byteOffset;
    // WebGL requires distinct buffers for element and vertex targets.
    const buffers = [gl.ARRAY_BUFFER, gl.ELEMENT_ARRAY_BUFFER].map(target => {
      const buffer = gl.createBuffer();
      gl.bindBuffer(target, buffer);
      gl.bufferData(target, data, gl.STATIC_DRAW);
      return buffer;
    });
    const matrix = index ? parts[0].model.extras.head! : [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
    return model.meshes[0].primitives.map(({ attributes, indices, material }) => {
      const bounds = model.accessors[attributes.POSITION];
      if (!index) for (let i = 0; i < 3; i++) {
        low[i] = Math.min(low[i], bounds.min[i]);
        high[i] = Math.max(high[i], bounds.max[i]);
      }
      const mat = model.materials[material];
      const [r,g,b] = mat.pbrMetallicRoughness.baseColorFactor;
      return () => {
        gl.uniformMatrix4fv(uniform("local"), false, matrix);
        gl.uniform4f(uniform("color"), r,g,b, +mat.name.endsWith(" ground"));
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers[0]);
        [attributes.POSITION, attributes.NORMAL].forEach((id, location) => {
          gl.enableVertexAttribArray(location);
          gl.vertexAttribPointer(location, 3, gl.FLOAT, false, 0, offset(id));
        });
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers[1]);
        gl.drawElements(gl.TRIANGLES, model.accessors[indices].count, gl.UNSIGNED_SHORT, offset(indices));
      };
    });
  });
  gl.uniform3fv(uniform("center"), low.map((v,i) => (v + high[i])/2));
  const size = Math.max(...high.map((v,i) => v-low[i]));
  return (yaw: number, zoom: number) => {
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.uniform1f(uniform("yaw"), yaw);
    gl.uniform1f(uniform("scale"), zoom*1.72/size);
    draws.forEach(draw => draw());
    canvas.dataset.calls = String(draws.length);
  };
}
