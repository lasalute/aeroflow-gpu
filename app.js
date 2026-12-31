/* ==========================================================================
   AeroFlow GPU · 风洞主控制器 (app.js)
   串联 WebGL2 流体引擎、障碍物画笔、空气动力学升阻力积分与交互 UI
   ========================================================================== */

(function () {
  "use strict";

  const canvas = document.getElementById("fluid-canvas");
  const webglErrorEl = document.getElementById("webgl-error");
  const sceneCaption = document.getElementById("scene-caption");

  const statFps = document.getElementById("stat-fps");
  const statDrag = document.getElementById("stat-drag");
  const statLift = document.getElementById("stat-lift");
  const statGrid = document.getElementById("stat-grid");

  const gaugeLift = document.getElementById("gauge-lift");
  const gaugeDrag = document.getElementById("gauge-drag");
  const gaugeLd = document.getElementById("gauge-ld");
  const liftBar = document.getElementById("lift-bar");

  const aoaWrap = document.getElementById("aoa-wrap");
  const sliderAoa = document.getElementById("slider-aoa");
  const sliderWind = document.getElementById("slider-wind");
  const sliderVort = document.getElementById("slider-vort");
  const sliderDecay = document.getElementById("slider-decay");

  const valAoa = document.getElementById("val-aoa");
  const valWind = document.getElementById("val-wind");
  const valVort = document.getElementById("val-vort");
  const valDecay = document.getElementById("val-decay");

  const btnClearDye = document.getElementById("btn-clear-dye");
  const btnClearWall = document.getElementById("btn-clear-wall");
  const btnPause = document.getElementById("btn-pause");
  const btnPhysics = document.getElementById("btn-physics");
  const btnShot = document.getElementById("btn-shot");
  const btnToggleDrawer = document.getElementById("btn-toggle-drawer");
  const btnCloseDrawer = document.getElementById("btn-close-drawer");

  const physicsDialog = document.getElementById("physics-dialog");
  const btnClosePhysics = document.getElementById("btn-close-physics");
  const btnPhysicsOk = document.getElementById("btn-physics-ok");

  // 手机端默认收起实验台留出宽敞风洞
  if (window.innerWidth <= 900) {
    document.body.classList.remove("drawer-open");
    btnToggleDrawer.setAttribute("aria-expanded", "false");
  }

  let engine;
  try {
    engine = new window.AeroFluid.FluidEngine(canvas);
  } catch (err) {
    webglErrorEl.hidden = false;
    webglErrorEl.textContent = err.message || "WebGL2 初始化失败";
    return;
  }

  const obstacles = new window.AeroObstacles.ObstacleField(engine.simW, engine.simH);

  let currentPreset = "airfoil";
  let currentView = 0; // 0=烟雾 1=涡量 2=流速 3=压强
  let currentTool = "flow"; // flow / wall / erase
  let paused = false;
  let aoaDeg = 8;
  let windSpeed = 1.7;
  let vorticity = 24;
  let dyeDissipation = 0.990;

  const PRESET_CAPTIONS = {
    airfoil: () => `✈️ NACA 2412 经典机翼 · 攻角 ${aoaDeg}° · 切到「压强」看上下压差如何托起飞机`,
    cylinder: () => `⚫ 经典圆柱绕流 · 切到「涡量」等待 3 秒看红蓝交替脱落的卡门涡街`,
    car: () => `🏎️ 流线超跑侧剖面 · 观察尾翼与快背如何引导尾流并产生下压力`,
    free: () => `🎨 自由流体艺术 · 在屏幕上任意滑动画出你的丝绸旋涡！`
  };

  function updateCaption() {
    sceneCaption.textContent = PRESET_CAPTIONS[currentPreset]();
  }

  function applyPreset(name, resetFlow = true) {
    currentPreset = name;
    document.querySelectorAll("button[data-preset]").forEach((btn) => {
      btn.setAttribute("aria-pressed", btn.dataset.preset === name ? "true" : "false");
    });
    aoaWrap.classList.toggle("disabled", name !== "airfoil");

    obstacles.setPreset(name, aoaDeg);
    engine.uploadObstacle(obstacles.canvas);
    if (resetFlow) {
      engine.clearDye();
      engine.clearVelocityAndPressure();
    }
    if (name === "free") {
      // 给自由流体模式一个开场绚烂旋涡
      engine.splat(0.32, 0.5, 2.2, 1.1, [0.15, 0.95, 1.35], 0.004);
      engine.splat(0.68, 0.5, -2.2, -1.1, [1.35, 0.35, 0.92], 0.004);
    }
    updateCaption();
  }

  function setView(mode) {
    currentView = mode;
    document.querySelectorAll("button[data-view]").forEach((btn) => {
      btn.setAttribute("aria-pressed", Number(btn.dataset.view) === mode ? "true" : "false");
    });
  }

  function setTool(tool) {
    currentTool = tool;
    canvas.setAttribute("data-tool", tool);
    document.querySelectorAll("button[data-tool]").forEach((btn) => {
      btn.setAttribute("aria-pressed", btn.dataset.tool === tool ? "true" : "false");
    });
  }

  function setDrawerOpen(open) {
    document.body.classList.toggle("drawer-open", open);
    btnToggleDrawer.setAttribute("aria-expanded", open ? "true" : "false");
    requestAnimationFrame(handleResize);
  }

  function handleResize() {
    const rect = canvas.parentElement.getBoundingClientRect();
    engine.initBuffers(rect.width, rect.height);
    statGrid.textContent = `${engine.simW}×${engine.simH}`;
    if (obstacles.simW !== engine.simW || obstacles.simH !== engine.simH) {
      obstacles.resize(engine.simW, engine.simH);
      if (currentPreset !== "free") {
        obstacles.setPreset(currentPreset, aoaDeg);
      }
      engine.uploadObstacle(obstacles.canvas);
    }
  }

  // =========================================================================
  // 指针交互（拨气流 / 手绘墙体 / 擦除）
  // =========================================================================
  let isDown = false;
  let lastNormX = 0;
  let lastNormY = 0;
  let hueClock = 0;

  function normCoords(e) {
    const r = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width))),
      y: Math.max(0, Math.min(1, (e.clientY - r.top) / Math.max(1, r.height)))
    };
  }

  function hslToRgb(h, s, l) {
    const a = s * Math.min(l, 1 - l);
    const f = (n) => {
      const k = (n + h * 12) % 12;
      return l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    };
    return [f(0) * 1.4, f(8) * 1.4, f(4) * 1.4];
  }

  canvas.addEventListener("pointerdown", (e) => {
    isDown = true;
    const { x, y } = normCoords(e);
    lastNormX = x;
    lastNormY = y;

    if (currentTool === "wall" || currentTool === "erase") {
      obstacles.beginStroke(x, y);
      obstacles.paint(x, y, 5.5, currentTool === "erase");
      engine.uploadObstacle(obstacles.canvas);
    } else {
      const rgb = hslToRgb((hueClock % 360) / 360, 0.92, 0.62);
      engine.splat(x, 1 - y, 0.4, 0.2, rgb, 0.0028);
    }
  });

  canvas.addEventListener("pointermove", (e) => {
    if (!isDown) return;
    const { x, y } = normCoords(e);
    if (currentTool === "wall" || currentTool === "erase") {
      obstacles.paint(x, y, 5.5, currentTool === "erase");
      engine.uploadObstacle(obstacles.canvas);
    } else {
      const dx = (x - lastNormX) * 68;
      const dy = -(y - lastNormY) * 68;
      hueClock += 6;
      const rgb = hslToRgb((hueClock % 360) / 360, 0.94, 0.62);
      engine.splat(x, 1 - y, dx, dy, rgb, 0.0026);
    }
    lastNormX = x;
    lastNormY = y;
  });

  window.addEventListener("pointerup", () => {
    isDown = false;
    obstacles.endStroke();
  });

  // 按钮绑定
  document.querySelectorAll("button[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => applyPreset(btn.dataset.preset, true));
  });
  document.querySelectorAll("button[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => setView(Number(btn.dataset.view)));
  });
  document.querySelectorAll("button[data-tool]").forEach((btn) => {
    btn.addEventListener("click", () => setTool(btn.dataset.tool));
  });

  sliderAoa.addEventListener("input", () => {
    aoaDeg = Number(sliderAoa.value);
    valAoa.textContent = `${aoaDeg}°`;
    if (currentPreset === "airfoil") {
      obstacles.setPreset("airfoil", aoaDeg);
      engine.uploadObstacle(obstacles.canvas);
      updateCaption();
    }
  });

  sliderWind.addEventListener("input", () => {
    windSpeed = Number(sliderWind.value);
    valWind.textContent = windSpeed.toFixed(1);
  });

  sliderVort.addEventListener("input", () => {
    vorticity = Number(sliderVort.value);
    valVort.textContent = String(vorticity);
  });

  sliderDecay.addEventListener("input", () => {
    dyeDissipation = Number(sliderDecay.value);
    valDecay.textContent = dyeDissipation.toFixed(3);
  });

  btnClearDye.addEventListener("click", () => engine.clearDye());
  btnClearWall.addEventListener("click", () => {
    obstacles.clear();
    engine.uploadObstacle(obstacles.canvas);
  });

  btnPause.addEventListener("click", () => {
    paused = !paused;
    btnPause.setAttribute("aria-pressed", paused ? "true" : "false");
    btnPause.textContent = paused ? "▶" : "⏸";
  });

  btnToggleDrawer.addEventListener("click", () => {
    setDrawerOpen(!document.body.classList.contains("drawer-open"));
  });
  btnCloseDrawer.addEventListener("click", () => setDrawerOpen(false));

  btnShot.addEventListener("click", () => {
    const url = engine.capturePng(currentView);
    const a = document.createElement("a");
    a.href = url;
    a.download = `AeroFlow-${currentPreset}-view${currentView}.png`;
    a.click();
  });

  // 物理方程弹窗
  btnPhysics.addEventListener("click", () => {
    if (typeof physicsDialog.showModal === "function") physicsDialog.showModal();
    else physicsDialog.setAttribute("open", "");
  });
  const closePhysics = () => {
    if (typeof physicsDialog.close === "function" && physicsDialog.open) physicsDialog.close();
    else physicsDialog.removeAttribute("open");
  };
  btnClosePhysics.addEventListener("click", closePhysics);
  btnPhysicsOk.addEventListener("click", closePhysics);
  physicsDialog.addEventListener("click", (e) => {
    if (e.target === physicsDialog) closePhysics();
  });

  // 快捷键
  window.addEventListener("keydown", (e) => {
    if (e.target && e.target.tagName === "INPUT") return;
    const k = e.key.toLowerCase();
    if (k === "1") setView(0);
    else if (k === "2") setView(1);
    else if (k === "3") setView(2);
    else if (k === "4") setView(3);
    else if (k === "r") engine.clearDye();
    else if (k === "p") setDrawerOpen(!document.body.classList.contains("drawer-open"));
    else if (e.code === "Space") {
      e.preventDefault();
      btnPause.click();
    } else if (k === "escape") {
      if (physicsDialog.open) closePhysics();
      else if (window.innerWidth <= 900) setDrawerOpen(false);
    }
  });

  window.addEventListener("resize", handleResize);

  // =========================================================================
  // 主渲染循环（FPS 统计 + 每 18 帧真实压强积分出升力/阻力）
  // =========================================================================
  let simTime = 0;
  let frameCount = 0;
  let fpsFrames = 0;
  let fpsLast = performance.now();

  function formatSigned(v) {
    return (v >= 0 ? "+" : "") + v.toFixed(2);
  }

  function loop(now) {
    frameCount++;
    fpsFrames++;
    if (now - fpsLast >= 500) {
      const fps = Math.round((fpsFrames * 1000) / (now - fpsLast));
      statFps.textContent = String(fps);
      fpsFrames = 0;
      fpsLast = now;
    }

    if (!paused) {
      simTime += 0.016;
      engine.step(0.016, {
        windMode: currentPreset !== "free",
        windSpeed,
        vorticity,
        dyeDissipation,
        time: simTime
      });

      if (frameCount % 16 === 0) {
        const f = engine.computeForces(obstacles.boundaryNormals);
        const dragStr = f.drag.toFixed(2);
        const liftStr = formatSigned(f.lift);
        statDrag.textContent = dragStr;
        statLift.textContent = liftStr;
        gaugeDrag.textContent = dragStr;
        gaugeLift.textContent = liftStr;
        gaugeLd.textContent = f.ldRatio.toFixed(2);

        const pct = Math.min(48, Math.abs(f.lift) * 14);
        if (f.lift >= 0) {
          liftBar.style.left = "50%";
          liftBar.style.width = `${pct}%`;
          liftBar.style.background = "#42f5a7";
        } else {
          liftBar.style.left = `${50 - pct}%`;
          liftBar.style.width = `${pct}%`;
          liftBar.style.background = "#ff5b6e";
        }
      }
    }

    engine.render(currentView);
    requestAnimationFrame(loop);
  }

  // 启动：默认 NACA 2412 经典机翼 + 8° 攻角
  handleResize();
  applyPreset("airfoil", true);
  requestAnimationFrame(loop);
})();
