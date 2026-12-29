// A tachometer for loading: will waiting make the picture better? CC0-1.0.
// After hfu/maplibre-gl-tile-tachometer-control (1f484aa) and the smooth needle of dwg7/tobe src/dials.js (e3c43eb), both CC0-1.0.

const RED = 20, FULL = 100;
/** Degrees from the left end of the dial: logarithmic, so a normal load still moves the needle */
export const turn = (n) => 180 * Math.min(1, Math.log(1 + n) / Math.log(1 + FULL));

const ARC = 'd="M10 52A40 40 0 0 1 90 52" stroke-width="5"', red = "#ff6b5e";
const SVG = `<svg viewBox="0 0 100 64" width="25" aria-hidden="true" fill="none" stroke="currentColor" style="display:block;margin:auto">
<path ${ARC} opacity=".4"/><path ${ARC} stroke="${red}" opacity=".6" pathLength="180" stroke-dasharray="0 ${turn(RED)} 180"/>
${[0, 5, 10, 20, 50, 100].map((n) => `<path d="M10 52h-6" stroke-width="2" transform="rotate(${turn(n)} 50 52)"/>`).join("")}
<path d="M50 52H16" stroke-width="4" stroke-linecap="round" style="transform-origin:50px 52px"/>
<circle cx="50" cy="52" r="4.5" fill="currentColor"/><text x="50" y="42" text-anchor="middle" font-size="26" fill="${red}" stroke="none">⚠</text></svg>`;

/** Draws the dial in a button. Returns the function that sets it.
 *  The needle has inertia: every 250 ms it aims 35% of the way on, and CSS turns it there slowly. */
export function dial(button) {
	button.innerHTML = SVG;
	const needle = button.querySelector("[stroke-linecap]"), warn = button.querySelector("text");
	if (!matchMedia("(prefers-reduced-motion: reduce)").matches) needle.style.transition = "transform .7s cubic-bezier(.3,.7,.3,1)";
	let aim = 0, at = 0, timer = 0;
	const step = () => {
		at = Math.abs(aim - at) < 2 ? aim : at + (aim - at) * 0.35;
		needle.style.transform = `rotate(${at.toFixed(1)}deg)`;
		needle.style.stroke = at < turn(RED) ? "" : red;
		timer = at === aim ? 0 : setTimeout(step, 250);
	};
	return (waiting, failed) => {
		aim = turn(waiting);
		if (!timer) step();
		warn.style.display = failed ? "" : "none";
		button.title = (waiting ? `${waiting} cells loading: waiting will make the picture better` : "Nothing loading: waiting will not change the picture") + (failed ? ` · ${failed} failed` : "");
	};
}
