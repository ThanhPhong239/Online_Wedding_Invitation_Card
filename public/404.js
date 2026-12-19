(function () {
  const bird = document.getElementById("bird");
  const magnifier = document.getElementById("magnifier");
  const arm = document.getElementById("arm");
  const glyphReveal = document.getElementById("glyphReveal");
  const bubble = document.getElementById("bubble");
  const pupilL = document.getElementById("pupilL");
  const pupilR = document.getElementById("pupilR");

  const phrases = ["nothing here", "check twice", "404...", "empty"];
  let phraseIdx = 0;

  let vw = window.innerWidth;
  let vh = window.innerHeight;
  let targetX = vw * 0.56;
  let targetY = vh * 0.62;
  let lensX = targetX;
  let lensY = targetY;
  let birdX = vw * 0.42;
  let lastInputAt = 0;
  let bubbleTimer = null;

  function showBubble() {
    bubble.textContent = phrases[phraseIdx % phrases.length];
    phraseIdx++;
    bubble.classList.add("is-visible");
    clearTimeout(bubbleTimer);
    bubbleTimer = setTimeout(() => bubble.classList.remove("is-visible"), 1400);
  }

  function onPointer(x, y) {
    targetX = Math.max(40, Math.min(vw - 40, x));
    targetY = Math.max(120, Math.min(vh - 30, y));
    lastInputAt = performance.now();
  }

  window.addEventListener("pointermove", (e) => onPointer(e.clientX, e.clientY), { passive: true });
  window.addEventListener("touchmove", (e) => {
    const t = e.touches && e.touches[0];
    if (t) onPointer(t.clientX, t.clientY);
  }, { passive: true });
  window.addEventListener("pointerdown", (e) => {
    onPointer(e.clientX, e.clientY);
    showBubble();
  }, { passive: true });

  window.addEventListener("resize", () => {
    vw = window.innerWidth;
    vh = window.innerHeight;
  });

  function tick(now) {
    if (now - lastInputAt > 2500) {
      const t = now * 0.0012;
      targetX = vw * 0.5 + Math.sin(t) * Math.min(vw * 0.24, 220);
      targetY = vh * 0.64 + Math.cos(t * 1.7) * 28;
    }

    lensX += (targetX - lensX) * 0.18;
    lensY += (targetY - lensY) * 0.18;

    const desiredBirdX = Math.max(70, Math.min(vw - 70, lensX + (lensX > birdX ? -78 : 78)));
    const dxBird = desiredBirdX - birdX;
    birdX += dxBird * 0.08;

    const walking = Math.abs(dxBird) > 2.2;
    bird.classList.toggle("is-walking", walking);
    bird.classList.toggle("facing-left", lensX < birdX);
    bird.style.left = `${birdX}px`;

    const rect = bird.getBoundingClientRect();
    const eyeCenterX = rect.left + rect.width * 0.6;
    const eyeCenterY = rect.top + rect.height * 0.42;
    const angle = Math.atan2(lensY - eyeCenterY, lensX - eyeCenterX);
    const ex = Math.cos(angle) * 2.5 * (lensX < birdX ? -1 : 1);
    const ey = Math.sin(angle) * 2.3;
    pupilL.setAttribute("cx", (61 + ex).toFixed(2));
    pupilL.setAttribute("cy", (48 + ey).toFixed(2));
    pupilR.setAttribute("cx", (78 + ex).toFixed(2));
    pupilR.setAttribute("cy", (48 + ey).toFixed(2));

    const radius = vw <= 600 ? 38 : 51;
    magnifier.style.transform = `translate3d(${lensX}px, ${lensY}px, 0)`;

    const handX = birdX + (lensX < birdX ? -24 : 24);
    const handY = rect.top + rect.height * 0.62;
    const dx = lensX - handX;
    const dy = lensY - handY;
    const dist = Math.hypot(dx, dy);
    const armAngle = Math.atan2(dy, dx);
    const armLen = Math.max(0, dist - radius);
    arm.style.width = `${armLen}px`;
    arm.style.transform = `translate3d(${handX}px, ${handY}px, 0) rotate(${armAngle}rad)`;

    const revealRect = glyphReveal.getBoundingClientRect();
    const relX = lensX - revealRect.left;
    const relY = lensY - revealRect.top;
    glyphReveal.style.clipPath = `circle(${radius}px at ${relX}px ${relY}px)`;

    requestAnimationFrame(tick);
  }

  setTimeout(showBubble, 900);
  requestAnimationFrame(tick);
})();
