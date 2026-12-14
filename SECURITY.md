# Security policy

## Reporting a vulnerability

Email **security@sprigr.com**. Please do not open a public issue, pull request or discussion for a security problem.

Include:

- what you found, and where (URL, endpoint, repository, package and version);
- the steps to reproduce it, and what an attacker could do with it;
- how to reach you for follow-up.

Do not include another person's data or a tenant's data in the report. Do not access, change or keep data that is not yours beyond what is needed to show the problem. If you reach someone else's data by accident, stop, and tell us what you saw.

## What happens next

- We acknowledge a report within two business days.
- A confirmed report is handled as an incident: a confirmed exposure of tenant data, or a security control that failed open, is our highest severity.
- We tell you when it is fixed, and we credit you in the release notes if you want that.

## Reporting a concern about an AI agent

Sprigr's AI agents act for our customers: they draft and send messages, change records and run tasks. If an agent acting through Sprigr harmed you, contacted you when it should not have, told you something untrue, or did something you think it should not have done, tell us at **security@sprigr.com** with "AI concern" in the subject. You do not need to be a Sprigr customer, and it does not need to be a security flaw.

Say what happened, when, and how the agent reached you (the email address, phone number or chat it used). We acknowledge it within two business days, as for a security report. A concern raised in good faith is never held against the person who raised it.

## Scope

In scope: the Sprigr platform and its services, meaning `sprigr.com` and its subdomains (including `team.sprigr.com`, `api.team.sprigr.com` and `mcp.team.sprigr.com`), the Sprigr marketplace apps, and the published `@sprigr/*` npm packages.

Out of scope:

- denial-of-service and load testing;
- social engineering of Sprigr or its customers;
- physical attacks;
- findings in third-party services we use, which should be reported to that provider;
- systems that are not operated by Sprigr.

## Safe harbour

We will not pursue or support legal action against research done in good faith that follows this policy. Good faith means: you stay within the scope above, you avoid privacy violations and service disruption, and you give us a reasonable time to fix the problem before you disclose it.

The machine-readable contact is at `https://sprigr.com/.well-known/security.txt` (RFC 9116).
