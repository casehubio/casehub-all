#!/usr/bin/env python3
"""
configure-maven-settings.py — configure Maven settings.xml for CI builds

Ported from overunity. Uses string insertion (not XML parsing) to avoid
corrupting namespaces when setup-java@v4 creates namespaced settings.xml.

Usage:
  python3 configure-maven-settings.py <settings.xml> --mirror-url URL
"""

import argparse
import re
from pathlib import Path


MIRROR_TEMPLATE = """\
    <mirror>
      <id>{id}</id>
      <mirrorOf>{mirror_of}</mirrorOf>
      <url>{url}</url>
    </mirror>"""


def _insert_into_section(content, section, fragment, settings_tag='</settings>'):
    close_tag = f'</{section}>'
    self_close = re.compile(rf'<{section}\s*/>')
    if close_tag in content:
        return content.replace(close_tag, f'{fragment}\n  {close_tag}', 1)
    if self_close.search(content):
        return self_close.sub(f'<{section}>\n{fragment}\n  </{section}>', content, count=1)
    return content.replace(settings_tag, f'  <{section}>\n{fragment}\n  </{section}>\n{settings_tag}', 1)


def add_mirror(content, mirror_url, mirror_id='google-central', mirror_of='central'):
    if mirror_id in content:
        return content
    fragment = MIRROR_TEMPLATE.format(url=mirror_url, id=mirror_id, mirror_of=mirror_of)
    return _insert_into_section(content, 'mirrors', fragment)


def configure(settings_path, mirror_url=None, mirror_id='google-central', mirror_of='central'):
    path = Path(settings_path)
    content = path.read_text()
    if mirror_url:
        content = add_mirror(content, mirror_url, mirror_id, mirror_of)
    path.write_text(content)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Configure Maven settings.xml')
    parser.add_argument('settings', help='Path to settings.xml')
    parser.add_argument('--mirror-url', default='', help='Maven mirror URL')
    parser.add_argument('--mirror-id', default='google-central', help='Mirror ID')
    parser.add_argument('--mirror-of', default='central', help='mirrorOf value')
    args = parser.parse_args()
    configure(args.settings, args.mirror_url or None, args.mirror_id, args.mirror_of)
