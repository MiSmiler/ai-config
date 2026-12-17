"""Summarize observable tool steps without forwarding raw events or output."""

from collections import Counter
from pathlib import Path
import re
from urllib.parse import urlsplit


class DeliveryError(Exception):
    pass


# Hide the remainder after a credential marker, including quoted or multi-word values.
CREDENTIAL = re.compile(
    r'''\b(?:\w+_)?(?:authorization|cookie|password|passwd|secret|token|api[_-]?key|bearer)["']?\s*[:=]'''
    r'|--(?:[\w-]*-)?(?:password|secret|token|api-key|auth|user)(?:\s+|=)'
    r'|\bbearer\s+(?!token\b)|(?<!\S)-u\s+', re.I
)


def compact(value, limit=120):
    text = ' '.join(value.split())
    text = re.sub(r'(?i)(://)[^/\s@]+@', r'\1[redacted]@', text)
    text = re.sub(r'(?i)(https?://[^\s?#]+)[?#]\S*', r'\1', text)
    match = CREDENTIAL.search(text)
    if match:
        text = text[:match.end()] + '[redacted]'
    return text if len(text) <= limit else text[:limit - 3] + '...'


def file_target(params):
    path = Path(params.get('Path') or 'unknown')
    parts = path.parts
    if path.name.lower() == 'skill.md' and path.parent.name:
        return 'Skills', compact(path.parent.name)
    if path.is_relative_to(Path.cwd()) and '..' not in parts:
        path = path.relative_to(Path.cwd())
    elif path.anchor or '..' in parts:
        tail = [part for part in parts if part not in (path.anchor, '..')]
        path = Path('...', *tail[-3:])
    label = compact(path.as_posix())
    start, end = params.get('StartLine'), params.get('EndLine')
    if type(start) is int or type(end) is int:
        label += f':{start or ""}-{end or ""}'
    return 'Files', label


def target(name, params):
    if name == 'read_file':
        return file_target(params)
    if name == 'run_command':
        return 'Commands', compact(params.get('CommandLine') or '') or 'unknown'
    if name == 'search_web':
        return 'Web searches', compact(params.get('query') or '') or 'unknown'
    if name == 'read_url_content':
        url = params.get('Url') or params.get('URL') or params.get('url') or ''
        try:
            page = urlsplit(url)
            if page.hostname:
                return 'Web pages', compact(page.hostname + page.path)
        except ValueError:
            pass
        return 'Web pages', 'unknown'
    return 'Other tools', name if re.fullmatch(r'[\w-]{1,64}', name) else 'unknown'


class Activity:
    def __init__(self):
        self.steps = {}

    def update(self, step):
        index, state = step.get('step_index'), step.get('state')
        info = step.get('tool_info', {})
        if type(index) is not int or not isinstance(state, str) or not isinstance(info, dict):
            raise DeliveryError('Invalid agy tool update.')
        name, params, issue = self.steps.get(index, ('unknown', {}, ''))
        name = step.get('tool_name') or info.get('name') or name
        params.update(info.get('parameters') or {})
        if info.get('error') or state == 'ERROR':
            issue = 'failed'
        elif state != 'DONE':
            issue = 'unfinished'
        else:
            issue = ''
            if name == 'run_command':
                output = info.get('output') or ''
                match = re.search(r'^Command exited with code (-?[1-9]\d*)\.', output, re.M)
                if match:
                    issue = 'exit ' + match[1]
                elif "The tool's output was truncated" in output:
                    issue = 'output truncated'
        self.steps[index] = name, params, issue

    def render(self, denied):
        rows = Counter()
        for name, params, issue in self.steps.values():
            group, label = target(name, params)
            rows[issue, group, label] += 1
        if not rows and not denied:
            return ''
        lines = ['Activity:']
        if denied:
            lines.append('- Permission denial reported')
        # Prioritize exceptions, then skill names. Count omitted calls, not labels.
        omitted = 0
        for issue, group, label in sorted(rows, key=lambda key: (not key[0], key[1] != 'Skills', key[1])):
            count = rows[issue, group, label]
            if len(lines) >= 25:
                omitted += count
                continue
            suffix = f' x{count}' if count > 1 else ''
            if issue:
                suffix += f' [{issue}]'
            lines.append(f'- {group}: {label}{suffix}')
        if omitted:
            lines.append(f'- {omitted} more tool calls omitted')
        return '\n'.join(lines) + '\n'
