"""The code study's state probe (server.py, "code study"): a conditional breakpoint at a statement the study chose reads
the game's own state every frame — closure variables of an IIFE included — without changing the game's source, and
never pauses the page (not even on a `debugger;` statement in the game)."""
import asyncio
import json
import tempfile
import unittest
from pathlib import Path

from simbrowser.server import Worker

PAGE = """<!doctype html><html><body><canvas id="c" width="360" height="640"></canvas><script>
(function () {
  var ship = { x: 180, y: 560 }, rocks = [], t = 0, mode = 'play', lives = 3;
  function spawn() { rocks.push({ x: 40 + (rocks.length * 70) % 280, y: 0, vy: 120 }); }
  function update(dt) {
    t += dt;
    if (Math.floor(t * 2) > rocks.length - 1 && rocks.length < 5) spawn();
    rocks.forEach(function (r) { r.y += r.vy * dt; });
    if (t > 1.0 && t < 1.04) { debugger; }
    if (t > 1.5) { mode = 'over'; lives = 0; }
  }
  var ctx = document.getElementById('c').getContext('2d');
  function draw() { ctx.clearRect(0, 0, 360, 640); ctx.fillRect(ship.x - 10, ship.y - 10, 20, 20); }
  function frame(ts) {
    requestAnimationFrame(frame);
    update(1 / 30);
    draw();
  }
  requestAnimationFrame(frame);
})();
</script></body></html>"""


async def session(page: Path, run_dir: Path, steps: list) -> list:
    w = Worker()
    await w.open({"run_dir": str(run_dir), "playable": str(page), "viewport": [360, 640], "dpr": 1, "fps": 30, "seed": 1,
                  "display": "headless", "record": False})
    out = []
    try:
        for kind, arg in steps:
            try:
                if kind == "step":
                    out.append(await w.step({"frames": arg, "capture": False}))
                else:
                    out.append(await getattr(w, kind)(arg))
            except Exception as e:  # noqa: BLE001 — the test checks the message
                out.append({"error": str(e)})
    finally:
        await w.close({})
    return out


class StateProbe(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        root = Path(cls.tmp.name)
        page = root / "game.html"
        page.write_text(PAGE)
        cls.r = asyncio.run(session(page, root / "run", [
            ("step", 2),
            ("scripts", {}),
            ("probe_set", {"anchor": "nope();", "expr": "1"}),
            ("probe_set", {"anchor": "rocks.", "expr": "1"}),
            ("probe_set", {"anchor": "update(1 / 30);", "expr": "{ mode, lives, ship: [ship.y, ship.x], rocks: rocks.map(r => [Math.round(r.y), r.x]) }"}),
            ("step", 10),
            ("probe_read", {"since_f": 0}),
            ("step", 40),  # past the `debugger;` statement at t = 1 s and the switch to "over" at 1.5 s
            ("probe_read", {}),
            ("probe_set", {"anchor": "update(1 / 30);", "expr": "{ mode, bad: notDefined.x }"}),
            ("step", 2),
            ("probe_read", {}),
            ("probe_clear", {}),
        ]))

    def test_scripts_lists_the_game_not_the_harness(self):
        srcs = [s["source"] for s in self.r[1]["scripts"]]
        self.assertTrue(any("function update(dt)" in s for s in srcs))
        self.assertFalse(any("__SIM_CFG" in s[:400] for s in srcs))

    def test_anchor_must_exist_and_be_unique(self):
        self.assertIn("not found", self.r[2]["error"])
        self.assertIn("occurs", self.r[3]["error"])

    def test_reads_closure_state_every_frame(self):
        self.assertTrue(self.r[4]["ok"], self.r[4])
        log = self.r[6]["log"]
        self.assertGreaterEqual(len(log), 9)
        frames = [x["f"] for x in log]
        self.assertEqual(frames, sorted(frames))
        self.assertEqual(len(set(frames)), len(frames), "one record per frame")
        v = json.loads(log[-1]["j"])
        self.assertEqual(v["mode"], "play")
        self.assertEqual(v["ship"], [560, 180])
        self.assertTrue(v["rocks"] and v["rocks"][0][0] > 0, v)

    def test_a_debugger_statement_does_not_stop_the_page(self):
        latest = self.r[8]["latest"]
        self.assertEqual(json.loads(latest["j"])["mode"], "over")
        self.assertGreaterEqual(self.r[12]["pauses"], 1)

    def test_errors_come_back_with_their_message(self):
        self.assertIn("notDefined", self.r[11]["latest"]["err"])


if __name__ == "__main__":
    unittest.main()
