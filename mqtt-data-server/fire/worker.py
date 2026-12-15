"""Read bounded JPEG frames from stdin and emit annotated JPEGs with ONNX Runtime."""
import argparse
import base64
import json
import sys

import cv2
import numpy as np
import onnxruntime as ort

SIZE = 640
LABELS = ['Fire', 'default', 'smoke']
EXPECTED = '22091935e9dbd7bd02a6a923f77875db599bafc0c784fe624de3c387925dba15'
MAX_JPEG = 1024 * 1024
COLORS = {0: (25, 55, 240), 2: (225, 145, 40)}


class Detector:
    def __init__(self, path, confidence=0.45):
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        self.engine = ort.InferenceSession(path, sess_options=options, providers=['CPUExecutionProvider'])
        meta = self.engine.get_modelmeta().custom_metadata_map
        if json.loads(meta.get('labels', 'null')) != LABELS or meta.get('source-checkpoint-sha256') != EXPECTED:
            raise ValueError('Expected the pinned Fire-8 detector.')
        self.input = self.engine.get_inputs()[0].name
        self.confidence = confidence
        cv2.setNumThreads(1)

    def annotate(self, image):
        height, width = image.shape[:2]
        scale = min(SIZE / width, SIZE / height)
        w, h = round(width * scale), round(height * scale)
        left, top = (SIZE - w) // 2, (SIZE - h) // 2
        padded = np.full((SIZE, SIZE, 3), 114, dtype=np.uint8)
        padded[top:top+h, left:left+w] = cv2.resize(image, (w,h))
        inp = np.ascontiguousarray(padded[:, :, ::-1].transpose(2,0,1)[None], dtype=np.float32) / 255
        output = self.engine.run(None, {self.input: inp})[0]
        if output.shape != (1, 7, 8400):
            raise ValueError('Unexpected detector output.')
        rows = output[0].T
        classes = rows[:, 4:].argmax(axis=1)
        scores = rows[:, 4:].max(axis=1)
        detected = []
        for cls, color in COLORS.items():
            candidates = np.flatnonzero((classes == cls) & (scores >= self.confidence) & np.isfinite(rows).all(axis=1))
            candidates = candidates[np.argsort(scores[candidates])[-300:]]
            rectangles, picked_scores = [], []
            for i in candidates:
                cx, cy, bw, bh = rows[i, :4]
                x1 = int(np.clip((cx - bw/2 - left)/scale, 0, width-1))
                x2 = int(np.clip((cx + bw/2 - left)/scale, 0, width-1))
                y1 = int(np.clip((cy - bh/2 - top)/scale, 0, height-1))
                y2 = int(np.clip((cy + bh/2 - top)/scale, 0, height-1))
                if x2 <= x1 or y2 <= y1:
                    continue
                rectangles.append([x1, y1, x2-x1, y2-y1])
                picked_scores.append(float(scores[i]))
            if not rectangles:
                continue
            keep = cv2.dnn.NMSBoxes(rectangles, picked_scores, self.confidence, 0.45, top_k=40)
            for j in np.asarray(keep, dtype=np.int64).reshape(-1):
                x, y, dx, dy = rectangles[j]
                name, score = LABELS[cls].lower(), picked_scores[j]
                detected.append({'class': name, 'confidence': round(score, 3)})
                label = f'{name.upper()} {score:.0%}'
                cv2.rectangle(image, (x,y), (x+dx,y+dy), color, 2)
                root_y = max(y, 20)
                label_w = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, .5, 1)[0][0]
                cv2.rectangle(image, (x,root_y-18), (min(x+label_w+8,width-1),root_y), color, -1)
                cv2.putText(image, label, (x+3,root_y-4), cv2.FONT_HERSHEY_SIMPLEX, .5, (255,255,255), 1, cv2.LINE_AA)
        return image, detected


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('model')
    p.add_argument('--image', help='Test a local image without a camera.')
    args = p.parse_args()
    model = Detector(args.model)
    if args.image:
        frame = cv2.imdecode(np.fromfile(args.image,dtype=np.uint8), cv2.IMREAD_COLOR)
        if frame is None:
            raise ValueError('Invalid test image.')
        _, detected = model.annotate(frame)
        print(json.dumps(detected), flush=True)
        return
    print('{"ready":true}', flush=True)
    for line in sys.stdin.buffer:
        try:
            if len(line) > MAX_JPEG * 4 // 3 + 8:
                raise ValueError('Frame too large.')
            jpeg = base64.b64decode(line.rstrip(b'\r\n'), validate=True)
            frame = cv2.imdecode(np.frombuffer(jpeg,dtype=np.uint8), cv2.IMREAD_COLOR)
            if frame is None or frame.shape[0] * frame.shape[1] > 1920 * 1080:
                raise ValueError('Invalid frame.')
            annotated, detected = model.annotate(frame)
            ok, encoded = cv2.imencode('.jpg', annotated, [cv2.IMWRITE_JPEG_QUALITY, 80])
            if not ok or len(encoded) > MAX_JPEG:
                raise ValueError('Invalid result.')
            print(json.dumps({
                'jpeg': base64.b64encode(encoded).decode('ascii'),
                'fire': any(item['class'] == 'fire' for item in detected),
            }), flush=True)
        except (ValueError, cv2.error):
            print('{"error":"frame"}', flush=True)


if __name__ == '__main__':
    main()
