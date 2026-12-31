# Security

Write to [support@usemodelme.com](mailto:support@usemodelme.com) if you find a security problem. Please do not open a public report for it.

Tell us the version, what somebody could do with it, and the steps to see it. Use an installation and files of your own. Do not send
other people's data, and do not test against an installation that is not yours.

We answer, and we tell you when a fix is out. We do not promise a time yet, and we pay no rewards.

Fixes go into the newest version. There are no fixes for older ones.

## What an installation relies on

- The service listens on loopback until you put a proxy with TLS in front. Over plain `http` to another machine a password can be
  read on the way.
- Secrets are files under `.local/`, made on your machine by `npm run local:init`. None is in this repository or in an image.
- The running service connects to the database with a role that cannot step around the separation of workspaces.
- Files lie as they are on your disk or in your bucket. Encrypt those if you need it.
- Whoever can run commands in the container can print a link that sets a new password for the owner.
