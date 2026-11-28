---
name: review_playbook
description: Use this checklist when reviewing code changes, pull requests, or diffs for correctness, security, and maintainability.
---

# Code Review Playbook

## When to Use

- When reviewing source changes, diffs, or pull requests
- Before pushing code or opening a PR
- Trigger keywords: `review`, `code review`, `pr review`, `pull request`, `audit`

## Review Checklist

### Correctness & Edge Cases
- [ ] All error paths return clear, actionable errors instead of silent failures
- [ ] Async operations have explicit timeouts and resource cleanup
- [ ] Boundary values, empty inputs, and malformed payloads are handled

### Security
- [ ] Zero hardcoded secrets, API keys, tokens, or credentials
- [ ] Outbound HTTP fetches validate protocols (`http:`/`https:`), redirects, and body limits
- [ ] Subprocesses pass argument arrays with `shell: false` (never string interpolation)
- [ ] File paths validate containment within allowed workspace/package roots

### Code Quality & Tests
- [ ] Shared logic is extracted cleanly instead of duplicated
- [ ] Unit/integration tests cover happy paths and failure cases after final edits
- [ ] No unused imports, temporary backup files, or dead code left behind
