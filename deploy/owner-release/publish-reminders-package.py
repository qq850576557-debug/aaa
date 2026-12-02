"""Build a pinned formal WeChat package and publish its own existing download route."""
import argparse
from hashlib import sha256
import importlib.util
from pathlib import Path
import re
import runpy
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', type=Path, required=True)
    parser.add_argument('--sha', required=True)
    args = parser.parse_args()
    if not re.fullmatch(r'[a-f0-9]{40}', args.sha):
        parser.error('请提供完整 Git SHA')
    here = Path(__file__).resolve().parent
    package = runpy.run_path(str(here / 'package-v21.py'))
    spec = importlib.util.spec_from_file_location('delivery', here.parent / 'source-download/publish.py')
    delivery = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(delivery)
    delivery.SOURCE = args.sha
    delivery.RELEASE = 'wechat-owner-reminders-' + args.sha[:7]
    delivery.FILENAME = 'chunmo-wechat-formal-' + args.sha[:7] + '.zip'
    delivery.SOURCE_SNIPPET = delivery.STATE / 'routes' / (delivery.RELEASE + '.conf')
    delivery.ROUTE = '/download/releases/' + delivery.RELEASE + '/' + delivery.FILENAME
    with tempfile.TemporaryDirectory(prefix='chunmo-formal-reminders-') as directory:
        zip_path = Path(directory) / delivery.FILENAME
        package['build'](args.repo, args.sha, package['APP_ID'], zip_path, package['PRIVACY_CONTACT'])
        data = zip_path.read_bytes()
    delivery.EXPECTED_SHA = sha256(data).hexdigest()
    delivery.publish(data, args.repo)


if __name__ == '__main__':
    main()
