"""Convert the pinned Fire-8 checkpoint locally. The Web never loads pickle."""
import argparse
import hashlib
from io import BytesIO
import json
from pathlib import Path

EXPECTED = '22091935e9dbd7bd02a6a923f77875db599bafc0c784fe624de3c387925dba15'
LABELS = ['Fire', 'default', 'smoke']


def export(checkpoint, target):
    data = checkpoint.read_bytes()
    if hashlib.sha256(data).hexdigest() != EXPECTED:
        raise ValueError('This is not the verified Fire-8 best.pt checkpoint.')
    import onnx
    import torch
    from ultralytics.nn import modules
    from ultralytics.nn.tasks import DetectionModel
    from ultralytics.utils import IterableSimpleNamespace

    torch.set_num_threads(2)
    allowed = [
        DetectionModel, set, (set, '__builtin__.set'),
        (IterableSimpleNamespace, 'ultralytics.yolo.utils.IterableSimpleNamespace'),
        torch.nn.Conv2d, torch.nn.BatchNorm2d, torch.nn.SiLU, torch.nn.Sequential,
        torch.nn.ModuleList, torch.nn.MaxPool2d, torch.nn.Upsample,
    ]
    allowed += [(getattr(modules, name), f'ultralytics.nn.modules.{name}')
                for name in ('Bottleneck', 'C2f', 'Concat', 'Conv', 'DFL', 'Detect', 'SPPF')]
    with torch.serialization.safe_globals(allowed):
        weights = torch.load(BytesIO(data), map_location='cpu', weights_only=True)
    model = weights.get('ema') or weights['model']
    if list(model.names.values()) != LABELS:
        raise ValueError('Expected the Fire-8 class mapping.')
    model.float().eval()
    head = model.model[-1]
    head.export, head.dynamic, head.format = True, False, 'onnx'
    example = torch.zeros(1, 3, 640, 640)
    temporary = target.with_name(target.name + '.tmp.onnx')
    try:
        with torch.inference_mode():
            output = model(example)
            if tuple(output.shape) != (1, 7, 8400):
                raise ValueError(f'Unexpected model output {tuple(output.shape)}')
            torch.onnx.export(model, (example,), str(temporary), opset_version=17,
                              input_names=['images'], output_names=['detections'], dynamo=False)
        graph = onnx.load(temporary)
        onnx.helper.set_model_props(graph, {'labels': json.dumps(LABELS), 'source-checkpoint-sha256': EXPECTED})
        onnx.checker.check_model(graph)
        onnx.save(graph, temporary)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('checkpoint', type=Path)
    parser.add_argument('destination', type=Path)
    args = parser.parse_args()
    export(args.checkpoint, args.destination)
