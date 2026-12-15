import unittest

import numpy as np
from worker import Detector


class FixtureEngine:
    def run(self, _, feed):
        image = feed['images']
        if image.shape != (1, 3, 640, 640):
            raise AssertionError('Expected padded RGB input')
        output = np.zeros((1, 7, 8400), dtype=np.float32)
        output[0, :, 0] = [180, 260, 80, 70, .8, .01, .02]  # Fire
        output[0, :, 1] = [182, 263, 80, 70, .7, .01, .02]  # duplicate Fire
        output[0, :, 2] = [475, 345, 110, 95, .02, .04, .83]  # smoke
        output[0, :, 3] = [240, 280, 90, 85, .53, .92, .01]  # default (ignored)
        output[0, :, 4] = [45, 90, 24, 30, .2, .01, .01]  # below threshold
        return [output]


class FireWorkerTests(unittest.TestCase):
    def test_letterbox_detection_suppresses_duplicates_and_ignores_default(self):
        detector = Detector.__new__(Detector)
        detector.engine, detector.input, detector.confidence = FixtureEngine(), 'images', .45
        frame = np.zeros((300, 600, 3), dtype=np.uint8)
        result, boxes = detector.annotate(frame)
        self.assertEqual(result.shape, (300, 600, 3))
        self.assertTrue(result.any())
        self.assertEqual(boxes, [{'class': 'fire', 'confidence': .8}, {'class': 'smoke', 'confidence': .83}])


if __name__ == '__main__':
    unittest.main()
