/* Small visual extras. Nothing here changes behaviour; CSS does the rest. */
const still = matchMedia("(prefers-reduced-motion: reduce)");

// Landing cards fade up as they scroll into view.
if ("IntersectionObserver" in window && !still.matches) {
  document.documentElement.classList.add("js");
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); }
  }, { threshold: 0.15 });
  document.querySelectorAll(".reveal").forEach((el) => io.observe(el));
}

// Round and length pickers: slide a highlight from the old choice to the new one.
document.addEventListener("click", (e) => {
  const btn = e.target.closest(".seg button");
  const seg = btn?.parentElement;
  const from = seg?.querySelector(".on");
  if (!from || from === btn || still.matches) return;
  const a = from.getBoundingClientRect(), b = btn.getBoundingClientRect();
  const ghost = document.createElement("div");
  ghost.className = "seg-ghost";
  document.body.appendChild(ghost);
  const box = (r) => ({ left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
  ghost.animate([box(a), box(b)], { duration: 280, easing: "cubic-bezier(.2,.8,.2,1)", fill: "forwards" }).onfinish = () => ghost.remove();
}, true);
