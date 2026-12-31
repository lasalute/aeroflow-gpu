/* ==========================================================================
   AeroFlow GPU · WebGL2 Navier-Stokes 求解引擎 (fluid.js)
   管理双缓冲（Ping-Pong）浮点帧缓冲 RGBA16F：
     velocity (速度场) / pressure (压强场) / dye (高清彩色烟雾场)
     curl (涡量场) / divergence (散度场) / obstacle (障碍物遮罩)
   ========================================================================== */

(function (global) {
  "use strict";

  const S = global.AeroShaders;

  function compileShader(gl, type, src, label) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh) || "Unknown shader error";
      throw new Error(`着色器编译失败 (${label}): ${log}`);
    }
    return sh;
  }

  function createProgram(gl, vertSrc, fragSrc, label) {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc, label + " VS");
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc, label + " FS");
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`着色器链接失败 (${label}): ${gl.getProgramInfoLog(prog)}`);
    }
    const uniforms = {};
    const count = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(prog, i);
      uniforms[info.name] = gl.getUniformLocation(prog, info.name);
    }
    return { program: prog, uniforms };
  }

  class FluidEngine {
    constructor(canvas) {
      this.canvas = canvas;
      const gl = canvas.getContext("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false
      });
      if (!gl) {
        throw new Error("你的浏览器暂不支持 WebGL2，无法启动 GPU 流体风洞。请使用新版 Chrome / Edge / Safari。");
      }
      this.gl = gl;

      const extFloat = gl.getExtension("EXT_color_buffer_float");
      const extHalf = gl.getExtension("EXT_color_buffer_half_float");
      if (!extFloat && !extHalf) {
        throw new Error("当前显卡环境不支持浮点帧缓冲（EXT_color_buffer_float）。");
      }
      this.linearExt = gl.getExtension("OES_texture_float_linear") || gl.getExtension("OES_texture_half_float_linear");
      this.filterMode = this.linearExt ? gl.LINEAR : gl.NEAREST;

      // 全屏三角形/四边形顶点缓冲
      const quadVerts = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);
      this.quadVbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
      gl.bufferData(gl.ARRAY_BUFFER, quadVerts, gl.STATIC_DRAW);

      this.programs = {
        inlet: createProgram(gl, S.BASE_VERT, S.WIND_INLET_FRAG, "inlet"),
        splat: createProgram(gl, S.BASE_VERT, S.SPLAT_FRAG, "splat"),
        advect: createProgram(gl, S.BASE_VERT, S.ADVECT_FRAG, "advect"),
        curl: createProgram(gl, S.BASE_VERT, S.CURL_FRAG, "curl"),
        vorticity: createProgram(gl, S.BASE_VERT, S.VORTICITY_FRAG, "vorticity"),
        divergence: createProgram(gl, S.BASE_VERT, S.DIVERGENCE_FRAG, "divergence"),
        pressure: createProgram(gl, S.BASE_VERT, S.PRESSURE_FRAG, "pressure"),
        gradSub: createProgram(gl, S.BASE_VERT, S.GRADIENT_SUB_FRAG, "gradSub"),
        pressEnc: createProgram(gl, S.BASE_VERT, S.PRESSURE_ENCODE_FRAG, "pressEnc"),
        display: createProgram(gl, S.BASE_VERT, S.DISPLAY_FRAG, "display")
      };

      this.simW = 288;
      this.simH = 180;
      this.dyeW = 960;
      this.dyeH = 600;
      this.obstacleTex = gl.createTexture();
      this.pressureBytes = null;
      this.smoothedDrag = 0;
      this.smoothedLift = 0;

      this.initBuffers(canvas.clientWidth || 960, canvas.clientHeight || 600);
    }

    createFBO(w, h, internalFormat, format, type, filter) {
      const gl = this.gl;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, type, null);

      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.viewport(0, 0, w, h);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);

      return {
        texture: tex,
        fbo,
        width: w,
        height: h,
        texelX: 1 / w,
        texelY: 1 / h,
        attach(unit) {
          gl.activeTexture(gl.TEXTURE0 + unit);
          gl.bindTexture(gl.TEXTURE_2D, tex);
          return unit;
        }
      };
    }

    createDoubleFBO(w, h, internalFormat, format, type, filter) {
      let fbo1 = this.createFBO(w, h, internalFormat, format, type, filter);
      let fbo2 = this.createFBO(w, h, internalFormat, format, type, filter);
      return {
        width: w,
        height: h,
        texelX: 1 / w,
        texelY: 1 / h,
        get read() { return fbo1; },
        get write() { return fbo2; },
        swap() {
          const tmp = fbo1;
          fbo1 = fbo2;
          fbo2 = tmp;
        }
      };
    }

    destroyTarget(t) {
      if (!t) return;
      const gl = this.gl;
      if (t.read) {
        gl.deleteFramebuffer(t.read.fbo);
        gl.deleteTexture(t.read.texture);
        gl.deleteFramebuffer(t.write.fbo);
        gl.deleteTexture(t.write.texture);
      } else {
        gl.deleteFramebuffer(t.fbo);
        gl.deleteTexture(t.texture);
      }
    }

    initBuffers(cssW, cssH) {
      const gl = this.gl;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.canvas.width = Math.max(1, Math.round(cssW * dpr));
      this.canvas.height = Math.max(1, Math.round(cssH * dpr));

      const aspect = Math.max(0.55, Math.min(2.6, cssW / Math.max(1, cssH)));
      const newSimW = cssW < 520 ? 192 : 288;
      const newSimH = Math.max(140, Math.min(240, Math.round(newSimW / aspect)));
      const newDyeW = cssW < 520 ? 540 : 960;
      const newDyeH = Math.max(360, Math.min(720, Math.round(newDyeW / aspect)));

      const needAlloc = !this.velocity || this.simW !== newSimW || this.simH !== newSimH;
      this.simW = newSimW;
      this.simH = newSimH;
      this.dyeW = newDyeW;
      this.dyeH = newDyeH;

      if (!needAlloc) return;

      this.destroyTarget(this.velocity);
      this.destroyTarget(this.pressure);
      this.destroyTarget(this.dye);
      this.destroyTarget(this.curl);
      this.destroyTarget(this.divergence);
      this.destroyTarget(this.pressReadback);

      this.velocity = this.createDoubleFBO(this.simW, this.simH, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, gl.LINEAR);
      this.pressure = this.createDoubleFBO(this.simW, this.simH, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, gl.NEAREST);
      this.dye = this.createDoubleFBO(this.dyeW, this.dyeH, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, gl.LINEAR);
      this.curl = this.createFBO(this.simW, this.simH, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, gl.NEAREST);
      this.divergence = this.createFBO(this.simW, this.simH, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, gl.NEAREST);
      this.pressReadback = this.createFBO(this.simW, this.simH, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.NEAREST);
      this.pressureBytes = new Uint8Array(this.simW * this.simH * 4);
    }

    uploadObstacle(obstacleCanvas) {
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.obstacleTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, obstacleCanvas);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    }

    clearDye() {
      const gl = this.gl;
      [this.dye.read, this.dye.write].forEach((t) => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
        gl.viewport(0, 0, t.width, t.height);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      });
    }

    clearVelocityAndPressure() {
      const gl = this.gl;
      [this.velocity.read, this.velocity.write, this.pressure.read, this.pressure.write].forEach((t) => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
        gl.viewport(0, 0, t.width, t.height);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      });
      this.smoothedDrag = 0;
      this.smoothedLift = 0;
    }

    bindObstacle(unit) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, this.obstacleTex);
      return unit;
    }

    blit(targetFbo, progObj) {
      const gl = this.gl;
      if (targetFbo) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo.fbo);
        gl.viewport(0, 0, targetFbo.width, targetFbo.height);
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      }
      const loc = gl.getAttribLocation(progObj.program, "aPosition");
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    useProg(progObj) {
      this.gl.useProgram(progObj.program);
      return progObj.uniforms;
    }

    splat(u, v, dx, dy, colorRGB, radius) {
      const gl = this.gl;
      const aspect = this.canvas.width / Math.max(1, this.canvas.height);

      let uform = this.useProg(this.programs.splat);
      gl.uniform1i(uform.uTarget, this.velocity.read.attach(0));
      gl.uniform1i(uform.uObstacle, this.bindObstacle(1));
      gl.uniform1f(uform.uAspect, aspect);
      gl.uniform2f(uform.uPoint, u, v);
      gl.uniform3f(uform.uColor, dx, dy, 0.0);
      gl.uniform1f(uform.uRadius, radius);
      this.blit(this.velocity.write, this.programs.splat);
      this.velocity.swap();

      gl.uniform1i(uform.uTarget, this.dye.read.attach(0));
      gl.uniform3f(uform.uColor, colorRGB[0], colorRGB[1], colorRGB[2]);
      gl.uniform1f(uform.uRadius, radius * 1.15);
      this.blit(this.dye.write, this.programs.splat);
      this.dye.swap();
    }

    step(dt, params) {
      const gl = this.gl;
      const { windMode, windSpeed, vorticity, dyeDissipation, time } = params;

      // 1. 风洞进风口与彩色烟线注入
      if (windMode) {
        let u = this.useProg(this.programs.inlet);
        gl.uniform1i(u.uTarget, this.velocity.read.attach(0));
        gl.uniform1i(u.uObstacle, this.bindObstacle(1));
        gl.uniform2f(u.uTexelSize, this.velocity.texelX, this.velocity.texelY);
        gl.uniform1f(u.uTime, time);
        gl.uniform1f(u.uWindSpeed, windSpeed);
        gl.uniform1i(u.uIsDye, 0);
        gl.uniform1i(u.uInjectJet, 0);
        this.blit(this.velocity.write, this.programs.inlet);
        this.velocity.swap();

        gl.uniform1i(u.uTarget, this.dye.read.attach(0));
        gl.uniform1i(u.uIsDye, 1);
        gl.uniform1i(u.uInjectJet, 1);
        this.blit(this.dye.write, this.programs.inlet);
        this.dye.swap();
      }

      // 2. 计算涡量
      let u = this.useProg(this.programs.curl);
      gl.uniform1i(u.uVelocity, this.velocity.read.attach(0));
      gl.uniform1i(u.uObstacle, this.bindObstacle(1));
      gl.uniform2f(u.uTexelSize, this.velocity.texelX, this.velocity.texelY);
      this.blit(this.curl, this.programs.curl);

      // 3. 涡量约束增强
      u = this.useProg(this.programs.vorticity);
      gl.uniform1i(u.uVelocity, this.velocity.read.attach(0));
      gl.uniform1i(u.uCurl, this.curl.attach(1));
      gl.uniform1i(u.uObstacle, this.bindObstacle(2));
      gl.uniform2f(u.uTexelSize, this.velocity.texelX, this.velocity.texelY);
      gl.uniform1f(u.uCurlStrength, vorticity);
      gl.uniform1f(u.uDt, dt);
      this.blit(this.velocity.write, this.programs.vorticity);
      this.velocity.swap();

      // 4. 计算散度
      u = this.useProg(this.programs.divergence);
      gl.uniform1i(u.uVelocity, this.velocity.read.attach(0));
      gl.uniform1i(u.uObstacle, this.bindObstacle(1));
      gl.uniform2f(u.uTexelSize, this.velocity.texelX, this.velocity.texelY);
      this.blit(this.divergence, this.programs.divergence);

      // 5. Jacobi 压力泊松迭代（28 轮，确保绕流压力分布准确漂亮）
      u = this.useProg(this.programs.pressure);
      gl.uniform1i(u.uDivergence, this.divergence.attach(1));
      gl.uniform1i(u.uObstacle, this.bindObstacle(2));
      gl.uniform2f(u.uTexelSize, this.velocity.texelX, this.velocity.texelY);
      gl.uniform1i(u.uWindMode, windMode ? 1 : 0);
      for (let i = 0; i < 28; i++) {
        gl.uniform1i(u.uPressure, this.pressure.read.attach(0));
        this.blit(this.pressure.write, this.programs.pressure);
        this.pressure.swap();
      }

      // 6. 亥姆霍兹投影：减去压强梯度
      u = this.useProg(this.programs.gradSub);
      gl.uniform1i(u.uPressure, this.pressure.read.attach(0));
      gl.uniform1i(u.uVelocity, this.velocity.read.attach(1));
      gl.uniform1i(u.uObstacle, this.bindObstacle(2));
      gl.uniform2f(u.uTexelSize, this.velocity.texelX, this.velocity.texelY);
      this.blit(this.velocity.write, this.programs.gradSub);
      this.velocity.swap();

      // 7. 平流速度场
      u = this.useProg(this.programs.advect);
      gl.uniform1i(u.uVelocity, this.velocity.read.attach(0));
      gl.uniform1i(u.uSource, this.velocity.read.attach(1));
      gl.uniform1i(u.uObstacle, this.bindObstacle(2));
      gl.uniform2f(u.uTexelSize, this.velocity.texelX, this.velocity.texelY);
      gl.uniform1f(u.uDt, dt);
      gl.uniform1f(u.uDissipation, windMode ? 0.996 : 0.985);
      this.blit(this.velocity.write, this.programs.advect);
      this.velocity.swap();

      // 8. 平流高清彩色烟雾场
      u = this.useProg(this.programs.advect);
      gl.uniform1i(u.uVelocity, this.velocity.read.attach(0));
      gl.uniform1i(u.uSource, this.dye.read.attach(1));
      gl.uniform1i(u.uObstacle, this.bindObstacle(2));
      gl.uniform2f(u.uTexelSize, this.dye.texelX, this.dye.texelY);
      gl.uniform1f(u.uDt, dt);
      gl.uniform1f(u.uDissipation, dyeDissipation);
      this.blit(this.dye.write, this.programs.advect);
      this.dye.swap();
    }

    // 真实压强积分：沿着障碍物表面外法线积分出阻力 Drag 与升力 Lift
    computeForces(boundaryNormals) {
      if (!boundaryNormals || boundaryNormals.length === 0) {
        this.smoothedDrag *= 0.8;
        this.smoothedLift *= 0.8;
        return { drag: 0, lift: 0, ldRatio: 0 };
      }

      const gl = this.gl;
      const u = this.useProg(this.programs.pressEnc);
      gl.uniform1i(u.uPressure, this.pressure.read.attach(0));
      this.blit(this.pressReadback, this.programs.pressEnc);

      gl.readPixels(0, 0, this.simW, this.simH, gl.RGBA, gl.UNSIGNED_BYTE, this.pressureBytes);

      let drag = 0;
      let lift = 0;
      const w = this.simW;
      const h = this.simH;
      const bytes = this.pressureBytes;

      for (let i = 0; i < boundaryNormals.length; i++) {
        const b = boundaryNormals[i];
        // 采样贴紧固体表面外侧一格的流体压强
        const sx = Math.max(0, Math.min(w - 1, Math.round(b.x + b.nx * 1.3)));
        const sy = Math.max(0, Math.min(h - 1, Math.round(b.y + b.ny * 1.3)));
        const encoded = bytes[(sy * w + sx) * 4] / 255;
        const p = (encoded - 0.5) / 0.42;
        drag += -p * b.nx;
        lift += -p * b.ny;
      }

      // 归一化方便阅读，保留真实物理正负号（正升力=向上托起机翼！）
      const scale = 10 / Math.max(18, boundaryNormals.length);
      const rawDrag = Math.abs(drag * scale);
      const rawLift = lift * scale;
      this.smoothedDrag = this.smoothedDrag * 0.72 + rawDrag * 0.28;
      this.smoothedLift = this.smoothedLift * 0.72 + rawLift * 0.28;

      const ldRatio = this.smoothedDrag > 0.05 ? this.smoothedLift / this.smoothedDrag : 0;
      return { drag: this.smoothedDrag, lift: this.smoothedLift, ldRatio };
    }

    render(viewMode) {
      const gl = this.gl;
      const u = this.useProg(this.programs.display);
      gl.uniform1i(u.uDye, this.dye.read.attach(0));
      gl.uniform1i(u.uVelocity, this.velocity.read.attach(1));
      gl.uniform1i(u.uCurl, this.curl.attach(2));
      gl.uniform1i(u.uPressure, this.pressure.read.attach(3));
      gl.uniform1i(u.uObstacle, this.bindObstacle(4));
      gl.uniform2f(u.uObsTexelSize, 1 / this.simW, 1 / this.simH);
      gl.uniform1i(u.uViewMode, viewMode);
      this.blit(null, this.programs.display);
    }

    capturePng(viewMode) {
      this.render(viewMode);
      return this.canvas.toDataURL("image/png");
    }
  }

  global.AeroFluid = { FluidEngine };
})(window);
