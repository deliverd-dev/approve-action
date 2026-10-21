# Deliverd Approval

Hold a GitHub Actions job until a person approves it.

The step asks the people you name, on [Deliverd](https://deliverd.dev), and
waits. They get a notification and decide on a page that works on a phone,
with the workflow run and the commit one click away. When they approve, the
job carries on. When they reject, request changes or nobody answers in time,
the step fails, so nothing after it runs.

```yaml
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Ask before deploying to production
        uses: deliverd-dev/approve-action@v1
        with:
          title: Deploy ${{ github.ref_name }} to production?
          why: CI is green on main. Release notes are in the PR.
          approvers: releases@example.com
          token: ${{ secrets.DELIVERD_TOKEN }}

      - run: ./deploy.sh
```

## Setup

1. Sign up at [deliverd.dev](https://deliverd.dev). It is free to start.
2. Create a token under **Settings → API tokens** with `approvals:write` and
   `approvals:read`.
3. Save it as a repository secret named `DELIVERD_TOKEN`.

## Inputs

| Input | | |
|---|---|---|
| `title` | required | What is being asked, as a headline. |
| `token` | required | The API token, as `${{ secrets.DELIVERD_TOKEN }}`. |
| `why` | | Why, what it affects, what it costs. The approver reads this first. |
| `approvers` | | Emails, user ids or team names, one per line or comma-separated. Your organisation's admins when omitted. |
| `risk` | | `low`, `medium`, `high` or `critical`. |
| `input` | | The values the next step will run with, as a JSON object. |
| `editable` | | Fields of `input` the approver may correct before approving. |
| `timeout-minutes` | `60` | How long to wait. When it passes, the request is withdrawn and the step fails. |
| `fail-on-reject` | `true` | Set to `false` to carry on and branch on `status` instead. |
| `ref` | | Your own reference for the request. Defaults to the repository, run, attempt and job. |
| `url` | `https://deliverd.dev` | Only if your organisation uses its own Deliverd address. |

## Outputs

| Output | |
|---|---|
| `status` | `approved`, `rejected`, `changes_requested`, `expired` or `cancelled`. |
| `approved` | `"true"` or `"false"`. |
| `approval-id` | The request's id. |
| `url` | The page the approver decided on. |
| `decided-by` | Who decided. |
| `note` | Their reason, when they gave one. |
| `approved-input` | With `input`, the approved values as JSON, including any corrections. Empty unless approved. |

## Let the approver adjust a value

```yaml
- id: approval
  uses: deliverd-dev/approve-action@v1
  with:
    title: Scale the API for the launch?
    input: '{"replicas": 6, "region": "eu-west-1"}'
    editable: replicas
    token: ${{ secrets.DELIVERD_TOKEN }}

- env:
    APPROVED: ${{ steps.approval.outputs.approved-input }}
  run: ./scale.sh "$(jq -r .replicas <<< "$APPROVED")"
```

## Branch instead of failing

```yaml
- id: approval
  uses: deliverd-dev/approve-action@v1
  with:
    title: Publish the weekly numbers?
    fail-on-reject: "false"
    token: ${{ secrets.DELIVERD_TOKEN }}

- if: steps.approval.outputs.approved == 'true'
  run: ./publish.sh
```

## Good to know

- Every request carries links to the workflow run and the commit, the branch,
  the workflow and who started it, so the approver does not have to ask.
- If an approver asks a question, it appears as a warning on the run with the
  command to answer it. The wait continues.
- Cancelling the run withdraws the request, so nobody approves a deploy that
  is no longer happening.
- The job keeps a runner busy while it waits. For waits longer than a few
  hours, prefer a short `timeout-minutes` and re-run the job.
- Needs Node 20 or later on the runner. GitHub-hosted runners have it.

MIT licensed. Questions and issues: [deliverd.dev](https://deliverd.dev).
