// Regulated release pipeline with OCap attenuation, OTP restart, Duran sign-offs, and Saga rollback
use fs, git, web, sh

input repo: str
input sha: str
input author: str

secret deploy_key = host.secret("DEPLOY_API_KEY")
sealed var audit_token = ""

migrate from v1 {
  audit_token = "migrated-legacy"
}

state verify {
  invoke checker = ComplianceAudit(repo, sha)
    with    { fs: fs.readonly("src/**"), web: none, sh: none }
    restart { strategy: "one_for_one", max: 3, within: 2m }

  on checker.passed(report) -> review(report)
  on checker.failed(err)    -> failed(err)
  after 10m                 -> failed("audit timed out")
}

state review(report) {
  entry {
    audit_token = report.id
    web.post("https://hooks.acme.dev/review", { repo, sha, summary: report.summary })?
  }

  on approve require {
    quorum: 2,
    distinct_from: author,
    proof: ssh_or_touchid,
    bind: sha,
    max_age: 24h
  } -> deploying

  on reject(why) -> aborted(why)
  after 48h      -> timed_out
}

state deploying {
  transact {
    rel = web.post("https://deploy.acme.dev/releases", { sha }, { auth: deploy_key })?
    errdefer web.delete("https://deploy.acme.dev/releases/" + rel.id, { auth: deploy_key })

    fs.edit("RELEASE.md",
      <<<old
        current: pending
      old>>>,
      <<<$new
        current: ${sha} (release ${rel.id})
      new>>>
    )
    $`./scripts/smoke-test.sh $sha`?
  }
  -> done({ sha, audit: "verified" })
}

final state done(out)
final state failed(reason)
final state aborted(reason)
final state timed_out
