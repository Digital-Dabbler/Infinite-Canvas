import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import unittest
from PIL import Image
from tile_repair import layout, split, merge, grid, padded, restore
import tempfile


class Geometry(unittest.TestCase):
    def test_grid_identity(self):
        passed = 0
        for size in [(447,251),(250,451),(511,511)]:
            im = Image.effect_noise(size, 60).convert('RGB')
            for count in [2,4,6,8,9,12,16,25,64]:
                for ratio in [None,(16,9),(1,1)]:
                    for overlap in [0,20,33,50]:
                        try:
                            p = grid(size,count,0,overlap,ratio)
                        except ValueError as error:
                            self.assertEqual(str(error),'empty_tile')
                            self.assertIsNotNone(ratio)
                            continue
                        passed += 1
                        src = padded(im,p)
                        self.assertEqual(len(p['boxes']),count)
                        if ratio:
                            self.assertEqual(p['tile'][0]*ratio[1],p['tile'][1]*ratio[0])
                        parts = {i:split(src,p,i) for i in reversed(range(count))}
                        self.assertEqual(merge(p,parts.__getitem__).tobytes(),im.tobytes(),p)
        self.assertGreaterEqual(passed,299)

    def test_scaled_markers(self):
        im = Image.new('RGB',(640,360))
        for xy in [(91,91),(351,170),(578,320)]:
            im.paste('white',(xy[0]-4,xy[1]-4,xy[0]+5,xy[1]+5))
        p = grid(im.size,4,2,20,(16,9))
        src = padded(im,p)
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)/'block.png'
            def generate(i):
                piece = split(src,p,i)
                piece.resize((1280,720) if i%2 else (320,180)).save(path)
                return restore(path,p['tile'])
            result = merge(p,generate)
            for xy in [(91,91),(351,170),(578,320)]:
                self.assertGreater(result.getpixel(xy)[0],245)
                self.assertLess(result.getpixel((xy[0]+8,xy[1]))[0],10)
            Image.new('RGB',(512,512)).save(path)
            with self.assertRaises(ValueError):
                restore(path,p['tile'])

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
