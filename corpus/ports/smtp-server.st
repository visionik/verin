/// Port of nodemailer/smtp-server RFC 5321 SMTP State Machine (MIT License).
/// Upstream: https://github.com/nodemailer/smtp-server/blob/v3.13.6/lib/smtp-connection.js
///
/// Models RFC 5321 SMTP envelope & DATA protocol as an explicit verified statechart:
/// `greeting -> ready -> mail_from -> rcpt_to -> receiving_data -> ready | closed`
/// - Enforces strict command ordering (503 Bad sequence of commands on out-of-order RCPT/DATA)
/// - Implements RFC 5321 §4.5.2 transparency dot-unstuffing (`..` -> `.`)
/// - Guards against `max_recipients` & `max_message_bytes` abuse invariants.

input server_name: str = "statescript.mail"
input max_recipients: int = 100
input max_message_bytes: int = 65536

var client_helo = ""
var mail_from = ""
var recipients = []
var data_lines = []
var data_bytes = 0
var messages_accepted = 0

invariant max_recipients >= 1
invariant recipients.len <= max_recipients
invariant messages_accepted >= 0

fn extract_addr(raw: str): str {
  lt = raw.indexOf("<")
  gt = raw.indexOf(">")
  if lt >= 0 && gt > lt { return raw.slice(lt + 1, gt).trim() }
  col = raw.indexOf(":")
  if col >= 0 { return raw.slice(col + 1).trim() }
  return raw.trim()
}

state greeting {
  entry {
    emit reply("220 " + server_name + " ESMTP ready\r\n")
  }
  on line(raw: str) {
    s = raw.trim()
    up = s.len >= 4 ? s.slice(0, 4).upper() : s.upper()
    if up == "EHLO" {
      client_helo = s.slice(4).trim()
      emit reply("250-" + server_name + "\r\n250-SIZE " + str(max_message_bytes) + "\r\n250 8BITMIME\r\n")
      -> ready
    } else if up == "HELO" {
      client_helo = s.slice(4).trim()
      emit reply("250 " + server_name + "\r\n")
      -> ready
    } else if up == "NOOP" {
      emit reply("250 OK\r\n")
    } else if up == "QUIT" {
      emit reply("221 Bye\r\n")
      -> closed
    } else {
      emit reply("503 Bad sequence of commands (send EHLO/HELO first)\r\n")
    }
  }
}

state ready {
  on line(raw: str) {
    s = raw.trim()
    up = s.upper()
    if up.starts("MAIL FROM:") {
      mail_from = extract_addr(s)
      recipients = []
      data_lines = []
      data_bytes = 0
      emit reply("250 OK\r\n")
      -> mail_started
    } else if up == "RSET" {
      mail_from = ""
      recipients = []
      emit reply("250 OK\r\n")
    } else if up == "NOOP" {
      emit reply("250 OK\r\n")
    } else if up == "QUIT" {
      emit reply("221 Bye\r\n")
      -> closed
    } else if up.starts("RCPT TO:") || up == "DATA" {
      emit reply("503 Bad sequence of commands\r\n")
    } else {
      emit reply("500 Unrecognized command\r\n")
    }
  }
}

state mail_started {
  on line(raw: str) {
    s = raw.trim()
    up = s.upper()
    if up.starts("RCPT TO:") {
      if recipients.len >= max_recipients {
        emit reply("452 Too many recipients\r\n")
      } else {
        addr = extract_addr(s)
        recipients = [...recipients, addr]
        emit reply("250 OK\r\n")
        -> rcpt_added
      }
    } else if up == "RSET" {
      mail_from = ""
      recipients = []
      emit reply("250 OK\r\n")
      -> ready
    } else if up == "QUIT" {
      emit reply("221 Bye\r\n")
      -> closed
    } else {
      emit reply("503 Need RCPT TO before DATA\r\n")
    }
  }
}

state rcpt_added {
  on line(raw: str) {
    s = raw.trim()
    up = s.upper()
    if up.starts("RCPT TO:") {
      if recipients.len >= max_recipients {
        emit reply("452 Too many recipients\r\n")
      } else {
        recipients = [...recipients, extract_addr(s)]
        emit reply("250 OK\r\n")
      }
    } else if up == "DATA" {
      data_lines = []
      data_bytes = 0
      emit reply("354 End data with <CR><LF>.<CR><LF>\r\n")
      -> receiving_data
    } else if up == "RSET" {
      mail_from = ""
      recipients = []
      emit reply("250 OK\r\n")
      -> ready
    } else if up == "QUIT" {
      emit reply("221 Bye\r\n")
      -> closed
    } else {
      emit reply("500 Unrecognized command\r\n")
    }
  }
}

state receiving_data {
  on line(raw: str) {
    clean = raw.ends("\r\n") ? raw.slice(0, raw.len - 2) : (raw.ends("\n") ? raw.slice(0, raw.len - 1) : raw)
    if clean == "." {
      body = data_lines.join("\r\n")
      messages_accepted += 1
      emit message(mail_from, recipients, body)
      emit reply("250 OK queued\r\n")
      mail_from = ""
      recipients = []
      data_lines = []
      data_bytes = 0
      -> ready
    } else {
      // RFC 5321 §4.5.2 dot-unstuffing
      unstuffed = clean.starts("..") ? clean.slice(1) : clean
      data_bytes += unstuffed.len + 2
      if data_bytes > max_message_bytes {
        emit reply("552 Message size exceeds limit\r\n")
        mail_from = ""
        recipients = []
        data_lines = []
        data_bytes = 0
        -> ready
      } else {
        data_lines = [...data_lines, unstuffed]
      }
    }
  }
}

final state closed

view stats: record = { helo: client_helo, accepted: messages_accepted, pending_rcpts: recipients.len }
