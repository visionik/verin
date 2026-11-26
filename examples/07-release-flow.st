// Runnable multi-machine FBP flow with semantic edge verbs:
//   feeds, informs, gates, cancels, triggers
use pty

machine Builder {
  state ready {
    on build(sha) {
      pty.writeln("[builder] built ${sha}")
      emit artifact(sha)
    }
  }
}

machine Reviewer {
  state pending {
    on approve(by) {
      pty.writeln("[reviewer] approved by ${by}")
      emit ok(by)
    } -> approved
  }
  final state approved
}

machine Deployer {
  var last_sha = ""
  state active {
    exit { pty.writeln("[deployer] exit cleanup ran!") }
    on ship(sha) {
      last_sha = sha
      pty.writeln("[deployer] shipped ${sha}")
      emit shipped(sha)
    }
    on fail(err) {
      emit failed(err)
    } -> broken(err)
  }
  final state broken(err)
}

machine Rollback {
  var rolled_back = ""
  state waiting {
    on run(err) {
      rolled_back = err
      pty.writeln("[rollback] compensated for: ${err}")
    } -> done(err)
  }
  final state done(err)
}

machine Watchdog {
  state watching {
    on trip(reason) {
      emit tripped(reason)
    }
  }
}

machine AuditLog {
  var count = 0
  state listening {
    on log(msg) {
      count += 1
      pty.writeln("[audit #${count}] ${msg}")
    }
  }
}

policy FastPipe  = pipe(buffer: 16, overflow: "block")
policy AuditPipe = pipe(buffer: 8, overflow: "drop_oldest")

flow ReleaseFlow {
  ci       = Builder()
  reviewer = Reviewer()
  deployer = Deployer()
  rollback = Rollback()
  watchdog = Watchdog()
  audit    = AuditLog()

  ci.artifact      feeds       deployer.ship under FastPipe
  reviewer.ok      gates       deployer
  deployer.shipped informs     audit.log     under AuditPipe
  deployer.failed  triggers    rollback.run
  watchdog.tripped cancels     ci, deployer
}
