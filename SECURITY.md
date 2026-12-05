# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: **Security → Report a vulnerability** on this repository. Do not open a public issue.

Include what you found, how to reproduce it, and what an attacker could do with it. Expect a first reply within a week.

## Scope

clipforge-audio runs FFmpeg on files you give it and builds FFmpeg filtergraphs from its own analysis. Issues worth reporting:

- **Filtergraph or argument injection.** Anything that lets a file name, caption, font path or option value change the FFmpeg command beyond its intended meaning.
- **Path issues.** Writing outside the output path you asked for, or temp files left with sensitive content.
- **Resource exhaustion.** A crafted media file that makes the analysis use unbounded memory or time. FFmpeg's own decoders are out of scope: report those to FFmpeg.

Only the latest release is supported.
