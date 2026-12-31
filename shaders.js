/* ==========================================================================
   AeroFlow GPU · WebGL2 Navier-Stokes 流体力学着色器 (shaders.js)
   所有计算都在你的显卡 (GPU) 上并行运行！
   这里的每一段 GLSL ES 3.00 代码，同时在画面的数万个网格像素上计算：
     1. ADVECT_FRAG         平流：流体顺着速度场搬运自己和彩色烟雾
     2. CURL_FRAG / VORT    涡量增强：放大细微旋涡，呈现清晰的卡门涡街
     3. DIVERGENCE_FRAG     散度：检查哪里的流体“挤在了一起”或“拉空了”
     4. PRESSURE_FRAG       压力泊松方程：28 轮 Jacobi 迭代求出真实压强分布
     5. GRADIENT_SUB_FRAG   亥姆霍兹投影：减去压强梯度，强制流体满足不可压缩定律
     6. DISPLAY_FRAG        科学可视化：烟雾 / 涡量 / 流速 / 压强 四大物理场
   ========================================================================== */

(function (global) {
  "use strict";

  const BASE_VERT = `#version 300 es
precision highp float;
in vec2 aPosition;
out vec2 vUv;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

  // 风洞左端进风口：持续注入向右的均匀风速与 7 股彩色烟线（带极微弱正弦扰动以触发真实卡门涡街）
  const WIND_INLET_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTarget;
uniform sampler2D uObstacle;
uniform vec2 uTexelSize;
uniform float uTime;
uniform float uWindSpeed;
uniform int uIsDye;
uniform int uInjectJet;

void main() {
  vec4 prev = texture(uTarget, vUv);
  float obs = texture(uObstacle, vUv).r;
  if (obs > 0.5) {
    fragColor = vec4(0.0);
    return;
  }

  // 右侧开放出风口边界：稍微吸收反射波，避免流体撞到屏幕右边缘反弹
  if (uIsDye == 0) {
    if (vUv.x < 0.032) {
      // 在对称圆柱后方引入极其微小的自然湍流扰动（< 2%），打破完全对称让卡门涡街自然脱落
      float jitter = sin(uTime * 3.8 + vUv.y * 14.0) * 0.045 * uWindSpeed;
      vec2 vel = vec2(uWindSpeed, jitter);
      fragColor = vec4(vel, 0.0, 1.0);
      return;
    }
    if (vUv.y < uTexelSize.y * 1.5 || vUv.y > 1.0 - uTexelSize.y * 1.5) {
      // 上下风洞壁面：自由滑移条件（垂直速度为 0）
      fragColor = vec4(prev.x, 0.0, 0.0, 1.0);
      return;
    }
    fragColor = prev;
    return;
  }

  // 烟雾通道：从左侧喷出 7 股清晰优雅的高对比彩色流线
  if (uInjectJet == 1 && vUv.x < 0.022) {
    vec3 dye = prev.rgb * 0.4;
    for (int i = 0; i < 7; i++) {
      float cy = 0.24 + float(i) * 0.086;
      float d = abs(vUv.y - cy);
      float band = exp(-d * d / 0.00018);
      vec3 col = mix(vec3(0.08, 0.90, 1.0), vec3(1.0, 0.36, 0.78), float(i) / 6.0);
      if (i == 3) col = vec3(1.0, 0.88, 0.28); // 中轴金黄流线，最直观展示驻点与绕流！
      dye += col * band * 1.35;
    }
    fragColor = vec4(min(dye, vec3(2.2)), 1.0);
    return;
  }

  fragColor = prev;
}`;

  // 鼠标拖拽注入速度或烟雾的高斯画笔
  const SPLAT_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTarget;
uniform sampler2D uObstacle;
uniform float uAspect;
uniform vec2 uPoint;
uniform vec3 uColor;
uniform float uRadius;

void main() {
  if (texture(uObstacle, vUv).r > 0.5) {
    fragColor = vec4(0.0);
    return;
  }
  vec2 p = vUv - uPoint;
  p.x *= uAspect;
  float splat = exp(-dot(p, p) / max(uRadius, 0.00001));
  vec4 base = texture(uTarget, vUv);
  fragColor = vec4(base.rgb + splat * uColor, 1.0);
}`;

  // 半拉格朗日平流（Semi-Lagrangian Advection）
  const ADVECT_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform sampler2D uObstacle;
uniform vec2 uTexelSize;
uniform float uDt;
uniform float uDissipation;

void main() {
  if (texture(uObstacle, vUv).r > 0.5) {
    fragColor = vec4(0.0);
    return;
  }
  vec2 vel = texture(uVelocity, vUv).xy;
  vec2 coord = clamp(vUv - uDt * vel * uTexelSize * 85.0, vec2(0.0), vec2(1.0));
  if (texture(uObstacle, coord).r > 0.5) {
    fragColor = texture(uSource, vUv) * uDissipation;
    return;
  }
  fragColor = uDissipation * texture(uSource, coord);
}`;

  // 计算涡量 ω = dv/dx - du/dy
  const CURL_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uVelocity;
uniform sampler2D uObstacle;
uniform vec2 uTexelSize;

void main() {
  if (texture(uObstacle, vUv).r > 0.5) {
    fragColor = vec4(0.0);
    return;
  }
  vec2 lUv = vUv - vec2(uTexelSize.x, 0.0);
  vec2 rUv = vUv + vec2(uTexelSize.x, 0.0);
  vec2 bUv = vUv - vec2(0.0, uTexelSize.y);
  vec2 tUv = vUv + vec2(0.0, uTexelSize.y);

  float vL = texture(uObstacle, lUv).r > 0.5 ? 0.0 : texture(uVelocity, lUv).y;
  float vR = texture(uObstacle, rUv).r > 0.5 ? 0.0 : texture(uVelocity, rUv).y;
  float uB = texture(uObstacle, bUv).r > 0.5 ? 0.0 : texture(uVelocity, bUv).x;
  float uT = texture(uObstacle, tUv).r > 0.5 ? 0.0 : texture(uVelocity, tUv).x;

  float curl = 0.5 * ((vR - vL) - (uT - uB));
  fragColor = vec4(curl, 0.0, 0.0, 1.0);
}`;

  // 涡量约束力（Vorticity Confinement）：让数值计算中容易耗散的小旋涡保持锐利生动
  const VORTICITY_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uVelocity;
uniform sampler2D uCurl;
uniform sampler2D uObstacle;
uniform vec2 uTexelSize;
uniform float uCurlStrength;
uniform float uDt;

void main() {
  if (texture(uObstacle, vUv).r > 0.5) {
    fragColor = vec4(0.0);
    return;
  }
  float L = abs(texture(uCurl, vUv - vec2(uTexelSize.x, 0.0)).x);
  float R = abs(texture(uCurl, vUv + vec2(uTexelSize.x, 0.0)).x);
  float B = abs(texture(uCurl, vUv - vec2(0.0, uTexelSize.y)).x);
  float T = abs(texture(uCurl, vUv + vec2(0.0, uTexelSize.y)).x);
  float C = texture(uCurl, vUv).x;

  vec2 force = 0.5 * vec2(T - B, L - R);
  float len = length(force) + 0.0001;
  force = (force / len) * uCurlStrength * C;
  force.y *= -1.0;

  vec2 vel = texture(uVelocity, vUv).xy + force * uDt;
  vel = clamp(vel, vec2(-4.8), vec2(4.8));
  fragColor = vec4(vel, 0.0, 1.0);
}`;

  // 计算散度 ∇·u（障碍物处采用无滑移边界：墙内速度强制为 0）
  const DIVERGENCE_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uVelocity;
uniform sampler2D uObstacle;
uniform vec2 uTexelSize;

void main() {
  if (texture(uObstacle, vUv).r > 0.5) {
    fragColor = vec4(0.0);
    return;
  }
  vec2 cVel = texture(uVelocity, vUv).xy;
  vec2 lUv = vUv - vec2(uTexelSize.x, 0.0);
  vec2 rUv = vUv + vec2(uTexelSize.x, 0.0);
  vec2 bUv = vUv - vec2(0.0, uTexelSize.y);
  vec2 tUv = vUv + vec2(0.0, uTexelSize.y);

  float uL = texture(uObstacle, lUv).r > 0.5 ? 0.0 : texture(uVelocity, lUv).x;
  float uR = texture(uObstacle, rUv).r > 0.5 ? 0.0 : texture(uVelocity, rUv).x;
  float vB = texture(uObstacle, bUv).r > 0.5 ? 0.0 : texture(uVelocity, bUv).y;
  float vT = texture(uObstacle, tUv).r > 0.5 ? 0.0 : texture(uVelocity, tUv).y;

  if (bUv.y < 0.0) vB = -cVel.y;
  if (tUv.y > 1.0) vT = -cVel.y;

  float div = 0.5 * ((uR - uL) + (vT - vB));
  fragColor = vec4(div, 0.0, 0.0, 1.0);
}`;

  // Jacobi 压力泊松求解器：在固体障碍物表面严格执行 Neumann 边界（dP/dn = 0）
  const PRESSURE_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uPressure;
uniform sampler2D uDivergence;
uniform sampler2D uObstacle;
uniform vec2 uTexelSize;
uniform int uWindMode;

void main() {
  if (texture(uObstacle, vUv).r > 0.5) {
    fragColor = vec4(0.0);
    return;
  }
  // 风洞右端开放出口：压强归零 (Dirichlet BC)，让尾流顺畅飞出画面
  if (uWindMode == 1 && vUv.x > 1.0 - uTexelSize.x * 1.5) {
    fragColor = vec4(0.0);
    return;
  }

  float pC = texture(uPressure, vUv).x;
  vec2 lUv = vUv - vec2(uTexelSize.x, 0.0);
  vec2 rUv = vUv + vec2(uTexelSize.x, 0.0);
  vec2 bUv = vUv - vec2(0.0, uTexelSize.y);
  vec2 tUv = vUv + vec2(0.0, uTexelSize.y);

  float pL = (lUv.x < 0.0 || texture(uObstacle, lUv).r > 0.5) ? pC : texture(uPressure, lUv).x;
  float pR = (rUv.x > 1.0 || texture(uObstacle, rUv).r > 0.5) ? pC : texture(uPressure, rUv).x;
  float pB = (bUv.y < 0.0 || texture(uObstacle, bUv).r > 0.5) ? pC : texture(uPressure, bUv).x;
  float pT = (tUv.y > 1.0 || texture(uObstacle, tUv).r > 0.5) ? pC : texture(uPressure, tUv).x;

  float div = texture(uDivergence, vUv).x;
  float pressure = (pL + pR + pB + pT - div) * 0.25;
  fragColor = vec4(pressure, 0.0, 0.0, 1.0);
}`;

  // 亥姆霍兹投影：从速度场减去压强梯度，使速度场变得“不可压缩”
  const GRADIENT_SUB_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uPressure;
uniform sampler2D uVelocity;
uniform sampler2D uObstacle;
uniform vec2 uTexelSize;

void main() {
  if (texture(uObstacle, vUv).r > 0.5) {
    fragColor = vec4(0.0);
    return;
  }
  float pC = texture(uPressure, vUv).x;
  vec2 lUv = vUv - vec2(uTexelSize.x, 0.0);
  vec2 rUv = vUv + vec2(uTexelSize.x, 0.0);
  vec2 bUv = vUv - vec2(0.0, uTexelSize.y);
  vec2 tUv = vUv + vec2(0.0, uTexelSize.y);

  float pL = (lUv.x < 0.0 || texture(uObstacle, lUv).r > 0.5) ? pC : texture(uPressure, lUv).x;
  float pR = (rUv.x > 1.0 || texture(uObstacle, rUv).r > 0.5) ? pC : texture(uPressure, rUv).x;
  float pB = (bUv.y < 0.0 || texture(uObstacle, bUv).r > 0.5) ? pC : texture(uPressure, bUv).x;
  float pT = (tUv.y > 1.0 || texture(uObstacle, tUv).r > 0.5) ? pC : texture(uPressure, tUv).x;

  vec2 vel = texture(uVelocity, vUv).xy - 0.5 * vec2(pR - pL, pT - pB);
  fragColor = vec4(vel, 0.0, 1.0);
}`;

  // 把浮点压强安全编码到 0..255 的 RGBA8 贴图，供 CPU 稳定读取并积分出真实升力/阻力
  const PRESSURE_ENCODE_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uPressure;

void main() {
  float p = texture(uPressure, vUv).x;
  float encoded = clamp(p * 0.42 + 0.5, 0.0, 1.0);
  fragColor = vec4(encoded, encoded, encoded, 1.0);
}`;

  // 最终显示着色器：支持 4 种真实物理场 + 金属质感障碍物描边
  const DISPLAY_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uDye;
uniform sampler2D uVelocity;
uniform sampler2D uCurl;
uniform sampler2D uPressure;
uniform sampler2D uObstacle;
uniform vec2 uObsTexelSize;
uniform int uViewMode;

vec3 speedPalette(float t) {
  vec3 c0 = vec3(0.02, 0.04, 0.12);
  vec3 c1 = vec3(0.06, 0.28, 0.58);
  vec3 c2 = vec3(0.06, 0.72, 0.78);
  vec3 c3 = vec3(0.95, 0.86, 0.24);
  vec3 c4 = vec3(1.0, 0.24, 0.20);
  if (t < 0.25) return mix(c0, c1, t / 0.25);
  if (t < 0.5)  return mix(c1, c2, (t - 0.25) / 0.25);
  if (t < 0.75) return mix(c2, c3, (t - 0.5) / 0.25);
  return mix(c3, c4, clamp((t - 0.75) / 0.25, 0.0, 1.0));
}

void main() {
  vec3 col = vec3(0.02, 0.035, 0.07);

  if (uViewMode == 0) {
    // 0: 烟雾流线视图
    vec3 dye = texture(uDye, vUv).rgb;
    col = col + dye / (1.0 + dye * 0.22) * 1.15;
  } else if (uViewMode == 1) {
    // 1: 涡量场（红色=逆时针旋涡，蓝色=顺时针旋涡，卡门涡街一清二楚！）
    float w = texture(uCurl, vUv).x * 4.5;
    vec3 pos = vec3(1.0, 0.28, 0.16) * clamp(w, 0.0, 1.0);
    vec3 neg = vec3(0.12, 0.62, 1.0) * clamp(-w, 0.0, 1.0);
    vec3 glow = vec3(1.0, 0.92, 0.6) * clamp(abs(w) - 0.72, 0.0, 1.0) * 1.2;
    col = vec3(0.03, 0.04, 0.08) + pos + neg + glow;
  } else if (uViewMode == 2) {
    // 2: 流速热力图
    float spd = length(texture(uVelocity, vUv).xy) * 0.58;
    col = speedPalette(clamp(spd, 0.0, 1.0));
  } else {
    // 3: 压强场（橙红=高压区，青蓝=低压吸力区！看机翼上蓝下红瞬间懂升力！）
    float p = texture(uPressure, vUv).x * 1.65;
    vec3 hi = vec3(1.0, 0.42, 0.10) * clamp(p, 0.0, 1.0);
    vec3 lo = vec3(0.08, 0.78, 1.0) * clamp(-p, 0.0, 1.0);
    vec3 mid = vec3(0.06, 0.09, 0.15);
    col = mid + hi + lo + vec3(1.0, 0.9, 0.7) * clamp(abs(p) - 0.8, 0.0, 1.0) * 0.65;
  }

  // 绘制极其清晰锐利的金属风洞模型（障碍物）与边缘高光
  float obs = texture(uObstacle, vUv).r;
  if (obs > 0.5) {
    float oL = texture(uObstacle, vUv - vec2(uObsTexelSize.x, 0.0)).r;
    float oR = texture(uObstacle, vUv + vec2(uObsTexelSize.x, 0.0)).r;
    float oB = texture(uObstacle, vUv - vec2(0.0, uObsTexelSize.y)).r;
    float oT = texture(uObstacle, vUv + vec2(0.0, uObsTexelSize.y)).r;
    float edge = 4.0 - (oL + oR + oB + oT);
    vec3 metal = vec3(0.11, 0.15, 0.22) + vec3(0.05, 0.07, 0.10) * smoothstep(0.0, 1.0, vUv.y);
    if (edge > 0.15) {
      col = mix(metal, vec3(0.76, 0.92, 1.0), clamp(edge * 0.72, 0.0, 1.0));
    } else {
      col = metal;
    }
  }

  fragColor = vec4(col, 1.0);
}`;

  global.AeroShaders = {
    BASE_VERT,
    WIND_INLET_FRAG,
    SPLAT_FRAG,
    ADVECT_FRAG,
    CURL_FRAG,
    VORTICITY_FRAG,
    DIVERGENCE_FRAG,
    PRESSURE_FRAG,
    GRADIENT_SUB_FRAG,
    PRESSURE_ENCODE_FRAG,
    DISPLAY_FRAG
  };
})(window);
