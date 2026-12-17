import io
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import ask_agy


def step(index, kind, state='DONE', **details):
    return {'event': 'step_update', 'step_update': dict(step_index=index, step_type=kind, state=state, **details)}


def tool(index, name, state='DONE', **info):
    return step(index, 'tool', state, tool_name=name, tool_info=info)


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        self.cid = str(uuid4())
        self.result = {'status': 'SUCCESS', 'conversation_id': self.cid, 'response': 'PRIVATE progress'}
        self.events = [
            step(1, 'agent_response', text_delta='PRIVATE plan'),
            step(100, 'agent_response', 'ACTIVE', text_delta='First\n```python\n'),
            step(100, 'agent_response', text_delta='    print(1)\n```'),
            step(101, 'checkpoint'),
            {'event': 'result', 'result': self.result},
        ]

    def invoke(self, *args, code=0, stderr=b'PRIVATE log', error=None, extra=b''):
        stream = b'\n'.join(json.dumps(e).encode() for e in self.events) + extra
        run = subprocess.CompletedProcess([], code, stream, stderr)
        stdout = io.TextIOWrapper(io.BytesIO())
        stderr = io.StringIO()
        with patch.object(subprocess, 'run', return_value=run, side_effect=error) as launch, \
             patch.object(sys, 'argv', ['ask_agy', *args, 'question']), \
             patch.object(sys, 'stdout', stdout), patch.object(sys, 'stderr', stderr):
            status = ask_agy.main()
            self.command = launch.call_args.args[0]
            self.options = launch.call_args.kwargs
        output = stdout.buffer.getvalue().decode() + stderr.getvalue()
        self.assertNotIn('PRIVATE', output)
        if status:
            self.assertNotIn('First', output)
        return status, output

    def test_native_markdown_and_launch(self):
        self.assertEqual(self.invoke(), (0, f'Conversation: {self.cid}\n\nAnswer:\nFirst\n```python\n    print(1)\n```\n'))
        self.assertEqual(self.command, ['agy', '--model', 'gemini-4-neon-medium', '--output-format', 'stream-json',
                                        '-p', ask_agy.INSTRUCTIONS + 'question'])
        self.assertEqual(self.options['timeout'], 900)
        self.assertEqual(self.options['stdin'], subprocess.DEVNULL)
        self.assertTrue(self.options['capture_output'])

    def test_explicit_resume_only(self):
        self.assertEqual(self.invoke('-r', self.cid)[0], 0)
        self.assertEqual(self.command[self.command.index('--conversation') + 1], self.cid)
        self.assertNotIn('--mode', self.command)
        self.assertEqual(self.command[self.command.index('--model') + 1], 'gemini-4-neon-medium')
        self.assertEqual(self.invoke('-r', str(uuid4()))[0], 1)

    def test_denied_after_plan(self):
        self.events[1:-1] = [tool(2, 'run_command', 'ERROR', error={'message': 'PRIVATE'})]
        self.result['denied_actions'] = ['PRIVATE']
        status, output = self.invoke()
        self.assertEqual(status, 1)
        self.assertIn('permission denial', output)
        self.assertIn('[failed]', output)
        for code in [0, 1]:
            self.assertIn('permission denial', self.invoke(code=code, stderr=b'PRIVATE permission auto-denied')[1])

    def test_no_fallback_to_progress(self):
        for last in [tool(110, 'read_file'), step(110, 'agent_response', 'ACTIVE', text_delta='PRIVATE'),
                     step(110, 'agent_response', text_delta=' '), step(110, 'agent_response', 'ERROR')]:
            self.events.insert(-1, last)
            self.assertEqual(self.invoke()[0], 1)
            self.events.pop(-2)

    def test_activity_groups_by_step_and_target(self):
        params = {'Path': str(Path.cwd() / 'src' / 'parser.py'), 'StartLine': 10, 'EndLine': 20}
        self.events[1:1] = [
            tool(2, 'read_file', 'ACTIVE', parameters=params), tool(2, 'read_file', output='PRIVATE'),
            step(3, 'agent_response', text_delta='PRIVATE progress'),
            tool(4, 'read_file', parameters=params),
            tool(5, 'read_file', parameters={'Path': '/PRIVATE/guide/SKILL.md'}),
            tool(6, 'search_web', parameters={'query': 'Python pathlib'}),
            tool(7, 'read_url_content', parameters={'Url': 'https://user:PRIVATE@example.org/docs/cli?a=PRIVATE#PRIVATE'}),
            tool(8, 'grep_search', parameters={'pattern': 'PRIVATE'}),
        ]
        status, output = self.invoke()
        self.assertEqual(status, 0)
        for expected in ['Files: src/parser.py:10-20 x2', 'Skills: guide', 'Web searches: Python pathlib',
                         'Web pages: example.org/docs/cli', 'Other tools: grep_search']:
            self.assertIn(expected, output)

    def test_useful_targets_and_credential_filtering(self):
        queries = ['HTTP/2 @types/node OAuth token refresh', 'site:example.org/docs display=grid', 'a' * 40]
        commands = ['python -B -m unittest', 'Get-Content README.md', 'jj --no-pager -R D:/repo diff']
        paths = [str(Path.cwd().parent / repo / 'src' / 'README.md') for repo in ['one', 'two']]
        calls = [('read_file', {'Path': path}) for path in paths]
        calls += [('search_web', {'query': query}) for query in queries]
        calls += [('run_command', {'CommandLine': cmd}) for cmd in commands + [
            'curl --token "PRIVATE value"', 'curl -H "Authorization: Bearer PRIVATE"',
            'curl https://user:PRIVATE@example.org/docs?key=PRIVATE', 'API_KEY=PRIVATE python app.py']]
        self.events[1:1] = [tool(i, name, parameters=params) for i, (name, params) in enumerate(calls, 2)]
        status, output = self.invoke()
        self.assertEqual(status, 0)
        for expected in queries + commands + ['.../one/src/README.md', '.../two/src/README.md', '[redacted]']:
            self.assertIn(expected, output)

    def test_issues_do_not_replace_final_answer(self):
        self.events[1:1] = [
            tool(2, 'run_command', parameters={'CommandLine': 'git diff src/main.py'},
                 output='PRIVATE\nCommand exited with code 1.'),
            tool(3, 'read_file', 'ERROR', error={'message': 'PRIVATE'}),
            tool(4, 'search_web', 'ACTIVE', parameters={'query': 'token=PRIVATE'}),
            tool(5, 'run_command', output="The tool's output was truncated PRIVATE"),
        ]
        self.result['denied_actions'] = ['PRIVATE']
        status, output = self.invoke()
        self.assertEqual(status, 0)
        for expected in ['git diff src/main.py [exit 1]', '[failed]', '[unfinished]', '[output truncated]',
                         'Permission denial', 'First']:
            self.assertIn(expected, output)

    def test_bounded_summary_prioritizes_failures(self):
        self.events[1:1] = [tool(i, 'read_file', parameters={'Path': str(i)}) for i in range(2, 42)]
        self.events.insert(-2, tool(42, 'read_file', 'ERROR', parameters={'Path': 'missing'}))
        output = self.invoke()[1]
        self.assertIn('missing [failed]', output)
        self.assertIn('17 more tool calls omitted', output)

    def test_invalid_stream(self):
        self.assertEqual(self.invoke(extra=b'\nPRIVATE')[0], 1)
        self.assertEqual(self.invoke(extra=b'\n{}')[0], 1)
        self.result['conversation_id'] = 'PRIVATE'
        self.assertIn('conversation ID', self.invoke()[1])
        self.events.pop()
        self.assertIn('Missing agy result', self.invoke()[1])
        self.events.append({'event': 'step_update', 'step_update': {'step_type': 'tool'}})
        self.assertIn('Invalid agy tool update', self.invoke()[1])

    def test_oversized_reply(self):
        self.events.insert(1, tool(2, 'read_file', parameters={'Path': 'report.md'}))
        for answer in ['\u4e2d' * 20000, 'line\n' * 2100]:
            self.events[3] = step(100, 'agent_response', text_delta=answer + 'PRIVATE')
            status, output = self.invoke()
            self.assertEqual(status, 0)
            for expected in [self.cid, 'Files: report.md', 'First', 'Answer truncated']:
                self.assertIn(expected, output)
            self.assertLessEqual(len(output.encode()), 48 * 1024 + 1)
            self.assertLessEqual(len(output.splitlines()), 1900)

    def test_stderr_is_only_a_hint(self):
        for warning in [b'Access is denied', b'permission denied']:
            self.assertNotIn('Permission denial', self.invoke(stderr=warning)[1])
        self.events[1:-1] = [tool(2, 'run_command', 'ERROR')]
        self.assertIn('permission denial', self.invoke(stderr=b'permission auto-denied')[1])

    def test_error_details(self):
        stderr = b'PRIVATE log\nError: Unknown model token=PRIVATE\nPRIVATE log'
        self.assertIn('Unknown model', self.invoke(code=2, stderr=stderr)[1])
        self.result.update(status='ERROR', error={'message': 'Quota exhausted'})
        self.assertIn('Quota exhausted', self.invoke()[1])
        self.assertIn('Quota exhausted', self.invoke(code=1, stderr=b'Error: PRIVATE')[1])
        self.events.insert(0, {'event': 'error', 'error': {'message': 'Model unavailable'}})
        self.assertIn('Model unavailable', self.invoke()[1])

    def test_process_failure(self):
        self.assertEqual(self.invoke(code=1)[0], 1)
        for error in [KeyboardInterrupt(), subprocess.TimeoutExpired('PRIVATE', 1), OSError('PRIVATE')]:
            self.assertEqual(self.invoke(error=error)[0], 1)


if __name__ == '__main__':
    unittest.main()
