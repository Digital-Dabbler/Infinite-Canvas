import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import unittest
from PIL import Image
from tile_repair import layout, split, merge


class Geometry(unittest.TestCase):
    def test_example(self):
        p = layout((4460, 2496), 4, 1024, 1024, 128)
        self.assertEqual(p['size'], [2736, 1532])
        self.assertEqual(p['xs'], [0, 896, 1712])
        self.assertEqual(p['ys'], [0, 508])

    def test_roundtrip(self):
        for size, overlap in [((777, 521), 0), ((81, 37), 24), ((513, 411), 160), ((101, 859), 32)]:
            p = layout(size, 0, 320, 256, overlap)
            im = Image.effect_noise(size, 50).convert('RGB')
            tiles = {i: split(im, p, i) for i in reversed(range(p['count']))}
            self.assertEqual(merge(p, tiles.__getitem__).tobytes(), im.tobytes())

    def test_limits(self):
        for args in [((9000, 9000), 0, 256, 256, 255), ((11, 42), 0, 256, 256, 256)]:
            with self.assertRaises(ValueError):
                layout(*args)
