#!/usr/bin/env python3
"""
Fetch the list of formats for a YouTube video using the vendored yt-dlp
(packages/yt-dlp), without any PO Token (POT) providers, and record every
HTTP request issued by the YouTube extractor as JSON.

Usage:
    python3 research/yt-dlp/record-formats.py VIDEO_ID [-o requests.json]
        [--formats-out formats.json] [--all-sources] [--keep-cache]
"""
import argparse
import base64
import inspect
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
YTDLP_DIR = os.path.normpath(os.path.join(HERE, '..', '..', 'packages', 'yt-dlp'))
sys.path.insert(0, YTDLP_DIR)

import yt_dlp  # noqa: E402
from yt_dlp.extractor.common import InfoExtractor  # noqa: E402
from yt_dlp.extractor.youtube.pot import _registry as pot_registry  # noqa: E402
from yt_dlp.utils.networking import HTTPHeaderDict  # noqa: E402


def disable_pot_providers():
    """Unregister every PO Token provider (built-in or plugin)."""
    pot_registry._pot_providers.value.clear()
    pot_registry._ptp_preferences.value.clear()


def encode_body(data):
    if data is None:
        return None
    if isinstance(data, str):
        data = data.encode()
    if not isinstance(data, (bytes, bytearray)):
        # file-like / iterables: not used by the YouTube extractor
        return {'repr': repr(data)}
    try:
        text = data.decode('utf-8')
    except UnicodeDecodeError:
        return {'base64': base64.b64encode(data).decode('ascii')}
    try:
        return {'json': json.loads(text)}
    except ValueError:
        return {'text': text}


def calling_extractor():
    """Find the InfoExtractor (if any) on the call stack that issued the request."""
    frame = inspect.currentframe()
    try:
        while frame is not None:
            obj = frame.f_locals.get('self')
            if isinstance(obj, InfoExtractor):
                return obj.IE_NAME
            # POT providers hold a reference to the IE as `self.ie`
            ie = getattr(obj, 'ie', None)
            if isinstance(ie, InfoExtractor):
                return f'{ie.IE_NAME}:{type(obj).__name__}'
            frame = frame.f_back
        return None
    finally:
        del frame


class RecordingYoutubeDL(yt_dlp.YoutubeDL):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.recorded_requests = []

    def urlopen(self, req):
        if isinstance(req, str):
            req = yt_dlp.networking.Request(req)
        # Effective headers, as the request handler sends them: std headers,
        # overridden by the request's own headers, plus the cookie jar.
        headers = HTTPHeaderDict(self.params['http_headers'], req.headers)
        if cookie := self.cookiejar.get_cookie_header(req.url):
            headers['Cookie'] = cookie
        entry = {
            'time': time.time(),
            'source': calling_extractor(),
            'method': req.method,
            'url': req.url,
            'headers': dict(headers),
            'body': encode_body(req.data),
        }
        self.recorded_requests.append(entry)
        try:
            res = super().urlopen(req)
        except Exception as e:
            entry['error'] = f'{type(e).__name__}: {e}'
            raise
        entry['response'] = {
            'status': res.status,
            'url': res.url,
            'headers': dict(res.headers),
        }
        return res


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('video_id')
    ap.add_argument('-o', '--output', default='-', help='requests JSON file (default: stdout)')
    ap.add_argument('--formats-out', help='also write the extracted formats list as JSON here')
    ap.add_argument('--all-sources', action='store_true',
                    help='record requests from every caller, not only the youtube extractor')
    ap.add_argument('--keep-cache', action='store_true',
                    help='use the yt-dlp cache (player JS etc. may then not be re-fetched)')
    args = ap.parse_args()

    opts = {
        'quiet': True,
        'no_warnings': False,
        'skip_download': True,
        'cachedir': None if args.keep_cache else False,
        'extractor_args': {
            # Never ask any POT provider for a token
            'youtube': {'fetch_pot': ['never']},
        },
    }

    with RecordingYoutubeDL(opts) as ydl:
        disable_pot_providers()
        url = f'https://www.youtube.com/watch?v={args.video_id}'
        info = ydl.extract_info(url, download=False)

        requests = ydl.recorded_requests
        if not args.all_sources:
            requests = [r for r in requests if (r['source'] or '').startswith('youtube')]

        payload = json.dumps(requests, indent=2, ensure_ascii=False)
        if args.output == '-':
            print(payload)
        else:
            with open(args.output, 'w', encoding='utf-8') as f:
                f.write(payload)

        formats = info.get('formats') or []
        print(f'{len(formats)} formats, {len(requests)} requests recorded', file=sys.stderr)
        if args.formats_out:
            with open(args.formats_out, 'w', encoding='utf-8') as f:
                json.dump((formats), f, indent=2, ensure_ascii=False)
                #json.dump(ydl.sanitize_info(formats), f, indent=2, ensure_ascii=False)
        else:
            for fmt in formats:
                print(f"  {fmt.get('format_id'):>8}  {fmt.get('ext'):>5}  {ydl.format_resolution(fmt):>10}  "
                      f"{fmt.get('format_note') or ''}", file=sys.stderr)


if __name__ == '__main__':
    main()
