/// Demonstrates zero-copy host streaming, uniform `.stream` modifiers,
/// SHA-256 side-taps, gzip compression, and a user-defined `: Transform` machine.
use fs, stream, crypto, pty

/// Stateful multiline stack-trace combiner (zero new keywords — just `: Transform` on `machine`).
machine JoinStackTraces : Transform {
  var current = ""

  state running {
    on item(line: str) {
      if line.starts("  at ") || line.starts("\t") {
        current += "\n" + line
      } else {
        if current.len > 0 { emit out(current) }
        current = line
      }
    }
    on eof {
      if current.len > 0 { emit out(current) }
      -> done
    }
  }

  final state done
}

rawLog = <<<log
INFO server started
TypeError: cannot read x
  at parse (src/parser.ts:12)
  at main (src/cli.ts:44)
INFO request 200
TypeError: null handle
  at exec (src/host.ts:91)
log>>>

entries = stream.from(rawLog)
  | stream.lines()
  | JoinStackTraces()
  | grep("TypeError")
  | take(5)

entries | map(. + "\n---\n") | pty.write.stream()
return { errors: entries.len, first: entries[0] }
