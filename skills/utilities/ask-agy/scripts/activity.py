"""Summarize observable tool steps without forwarding raw events or output."""

from collections import Counter
from pathlib import Path
import re
from urllib.parse import urlsplit


class DeliveryError(Exception):
    pass


def compact(value):
    text = ' '.join(value.split())
    return text if len(text) <= 120 else text[:117] + '...'


def file_target(params):
    path = Path(params.get('Path') or 'unknown')
    parts = path.parts
    if path.name.lower() == 'skill.md' and path.parent.name:
        return 'Skills', compact(path.parent.name)
    if path.is_relative_to(Path.cwd()):
        path = path.relative_to(Path.cwd())
    elif path.is_absolute() or '..' in parts:
        path = Path(path.name)
    label = compact(path.as_posix())
    start, end = params.get('StartLine'), params.get('EndLine')
    if type(start) is int or type(end) is int:
        label += f':{start or ""}-{end or ""}'
    return 'Files', label


def command_label(command):
    # Preserve common read-only command names, not scripts, paths or argument values.
    words = command.split()
    if not words or words[0] not in {'jj', 'git', 'python', 'python3', 'agy', 'rg', 'ls', 'echo', 'npm', 'cargo'}:
        return '[hidden]'
    label = words[0]
    for word in words[1:]:
        if word not in {'--version', '--help', '--no-pager', 'diff', 'status', 'show', 'log', '--summary', '-m', 'unittest', 'pytest', 'test'}:
            return label + ' ...'
        label += ' ' + word
    return compact(label)


def target(name, params):
    if name == 'read_file':
        return file_target(params)
    if name == 'run_command':
        return 'Commands', command_label(params.get('CommandLine', ''))
    if name == 'search_web':
        query = params.get('query', '')
        if re.search(r'://|@|[\\/]|[=]|password|secret|token|api[_ -]?key|bearer|[\w-]{32}', query, re.I):
            return 'Web searches', '[hidden]'
        return 'Web searches', compact(query) or 'unknown'
    if name == 'read_url_content':
        url = params.get('Url') or params.get('URL') or params.get('url') or ''
        return 'Web pages', compact(urlsplit(url).hostname or 'unknown')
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
