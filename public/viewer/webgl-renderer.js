/**
 * webgl-renderer.js — WebGL2 instanced renderer for Gallery.
 *
 * Tier-2 additions:
 *   - RGB8 internal format (opaque atlases don't need an alpha channel) → −25% VRAM
 *   - Mipmap chain + LINEAR_MIPMAP_LINEAR + anisotropic filtering → no aliasing when downsampled
 *   - TRIANGLE_STRIP with 4 verts (was TRIANGLES with 6) → −33% vertex shader invocations
 *
 * The instance buffer is exposed (renderer.instanceData) so the caller can fill
 * it directly without per-sprite object allocations.
 */

const FLOATS_PER_INSTANCE = 8;   // [sx, sy, sw, sh, u, v, uw, vh]
const BYTES_PER_INSTANCE = FLOATS_PER_INSTANCE * 4;
const MAX_INSTANCES = 16384;

export class WebGLRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      premultipliedAlpha: false,
    });
    if (!this.gl) throw new Error("WebGL2 not supported");

    this.textures = new Map();          // ImageBitmap -> WebGLTexture
    this.maxInstances = MAX_INSTANCES;
    this.bytesPerInstance = BYTES_PER_INSTANCE;
    this.instanceData = new Float32Array(MAX_INSTANCES * FLOATS_PER_INSTANCE);

    this._initExtensions();
    this._initShaders();
    this._initBuffers();
  }

  _initExtensions() {
    const gl = this.gl;
    const anisoExt =
      gl.getExtension("EXT_texture_filter_anisotropic") ||
      gl.getExtension("MOZ_EXT_texture_filter_anisotropic") ||
      gl.getExtension("WEBKIT_EXT_texture_filter_anisotropic");
    if (anisoExt) {
      this.anisoExt = anisoExt;
      this.maxAniso = Math.min(8, gl.getParameter(anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT));
    }
  }

  _initShaders() {
    const gl = this.gl;
    const vsSource = `#version 300 es
      layout(location = 0) in vec2 a_quad_pos;
      layout(location = 1) in vec4 a_rect;
      layout(location = 2) in vec4 a_uv;
      uniform vec2 u_resolution;
      uniform float u_scroll_y;
      out vec2 v_uv;
      void main() {
        vec2 pixel_pos = vec2(a_rect.x, a_rect.y - u_scroll_y) + a_quad_pos * vec2(a_rect.z, a_rect.w);
        vec2 clip_pos = (pixel_pos / u_resolution) * 2.0 - 1.0;
        clip_pos.y *= -1.0;
        gl_Position = vec4(clip_pos, 0.0, 1.0);
        v_uv = vec2(a_uv.x, a_uv.y) + a_quad_pos * vec2(a_uv.z, a_uv.w);
      }
    `;
    const fsSource = `#version 300 es
      precision highp float;
      in vec2 v_uv;
      uniform sampler2D u_texture;
      out vec4 outColor;
      void main() { outColor = vec4(texture(u_texture, v_uv).rgb, 1.0); }
    `;
    const vs = this._compileShader(gl.VERTEX_SHADER, vsSource);
    const fs = this._compileShader(gl.FRAGMENT_SHADER, fsSource);
    this.program = gl.createProgram();
    gl.attachShader(this.program, vs);
    gl.attachShader(this.program, fs);
    gl.linkProgram(this.program);
    if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) {
      throw new Error("Program link error: " + gl.getProgramInfoLog(this.program));
    }
    this.uResolutionLoc = gl.getUniformLocation(this.program, "u_resolution");
    this.uScrollYLoc    = gl.getUniformLocation(this.program, "u_scroll_y");
    this.uTextureLoc    = gl.getUniformLocation(this.program, "u_texture");
  }

  _compileShader(type, source) {
    const gl = this.gl;
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const info = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error("Shader compile error: " + info);
    }
    return shader;
  }

  _initBuffers() {
    const gl = this.gl;
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    // Unit quad — 4 verts for TRIANGLE_STRIP: (0,0) (1,0) (0,1) (1,1)
    const quadBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      0, 0,
      1, 0,
      0, 1,
      1, 1,
    ]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(0, 0);

    // Instance buffer
    this.instanceBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, MAX_INSTANCES * BYTES_PER_INSTANCE, gl.DYNAMIC_DRAW);

    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, BYTES_PER_INSTANCE, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, BYTES_PER_INSTANCE, 16);
    gl.vertexAttribDivisor(2, 1);

    gl.bindVertexArray(null);
  }

  getTexture(bitmap) {
    let tex = this.textures.get(bitmap);
    if (tex !== undefined) return tex;

    const gl = this.gl;
    tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);

    // RGB8 internal format — atlases are opaque, no alpha needed.
    // 25% less VRAM than RGBA8 (12 MB vs 16 MB per 2048² atlas).
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB8, gl.RGB, gl.UNSIGNED_BYTE, bitmap);

    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    // Mipmaps prevent aliasing/shimmer when sprites are rendered smaller than
    // their LOD. Adds 33% VRAM (12 MB → 16 MB), still less than the original RGBA8.
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);

    if (this.anisoExt) {
      gl.texParameterf(gl.TEXTURE_2D, this.anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, this.maxAniso);
    }

    this.textures.set(bitmap, tex);
    return tex;
  }

  deleteTexture(bitmap) {
    const tex = this.textures.get(bitmap);
    if (tex !== undefined) {
      this.gl.deleteTexture(tex);
      this.textures.delete(bitmap);
    }
  }

  /**
   * Render pre-built batches (caller fills this.instanceData directly).
   */
  renderBatches(scrollTopPx, totalInstances, batchTextures, batchCounts, batchOffsetsBytes, batchCount) {
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.067, 0.067, 0.067, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (batchCount === 0 || totalInstances === 0) return;

    gl.useProgram(this.program);
    gl.uniform2f(this.uResolutionLoc, this.canvas.width, this.canvas.height);
    gl.uniform1f(this.uScrollYLoc, scrollTopPx);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.uTextureLoc, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.bufferSubData(
      gl.ARRAY_BUFFER,
      0,
      this.instanceData,
      0,
      totalInstances * FLOATS_PER_INSTANCE
    );

    for (let b = 0; b < batchCount; b++) {
      const count = batchCounts[b];
      if (count === 0) continue;
      const byteOffset = batchOffsetsBytes[b];
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, BYTES_PER_INSTANCE, byteOffset);
      gl.vertexAttribPointer(2, 4, gl.FLOAT, false, BYTES_PER_INSTANCE, byteOffset + 16);
      gl.bindTexture(gl.TEXTURE_2D, batchTextures[b]);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    }
  }
}
