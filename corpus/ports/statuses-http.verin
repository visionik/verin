/// Port of jshttp/statuses (MIT License) — HTTP Status Code Reason Phrase & Semantics Classifier.
/// Upstream: https://github.com/jshttp/statuses/blob/master/index.js
///
/// Zero-dependency HTTP status code classifier compiled into LLVM `switch i32` lookup tables:
/// - `message(code)`: returns standard IANA HTTP status reason phrase
/// - `is_redirect(code)`, `is_empty(code)`, `is_retry(code)`, `status_class(code)`.

fn status_message(code: int): str {
  return match code {
    100 => "Continue"
    101 => "Switching Protocols"
    102 => "Processing"
    103 => "Early Hints"
    200 => "OK"
    201 => "Created"
    202 => "Accepted"
    204 => "No Content"
    205 => "Reset Content"
    206 => "Partial Content"
    300 => "Multiple Choices"
    301 => "Moved Permanently"
    302 => "Found"
    303 => "See Other"
    304 => "Not Modified"
    307 => "Temporary Redirect"
    308 => "Permanent Redirect"
    400 => "Bad Request"
    401 => "Unauthorized"
    402 => "Payment Required"
    403 => "Forbidden"
    404 => "Not Found"
    405 => "Method Not Allowed"
    406 => "Not Acceptable"
    408 => "Request Timeout"
    409 => "Conflict"
    410 => "Gone"
    411 => "Length Required"
    412 => "Precondition Failed"
    413 => "Payload Too Large"
    414 => "URI Too Long"
    415 => "Unsupported Media Type"
    416 => "Range Not Satisfiable"
    418 => "I'm a Teapot"
    422 => "Unprocessable Entity"
    426 => "Upgrade Required"
    428 => "Precondition Required"
    429 => "Too Many Requests"
    431 => "Request Header Fields Too Large"
    451 => "Unavailable For Legal Reasons"
    500 => "Internal Server Error"
    501 => "Not Implemented"
    502 => "Bad Gateway"
    503 => "Service Unavailable"
    504 => "Gateway Timeout"
    505 => "HTTP Version Not Supported"
    _   => ""
  }
}

fn is_redirect_code(code: int): bool {
  return code == 300 || code == 301 || code == 302 || code == 303 || code == 305 || code == 307 || code == 308
}

fn is_empty_code(code: int): bool {
  return code == 204 || code == 205 || code == 304
}

fn is_retry_code(code: int): bool {
  return code == 502 || code == 503 || code == 504
}

fn classify_status(code: int): record {
  msg = status_message(code)
  cls = int(math.floor(code / 100))
  return {
    ok: msg != "",
    code: code,
    message: msg,
    class: cls,
    redirect: is_redirect_code(code),
    empty: is_empty_code(code),
    retry: is_retry_code(code)
  }
}

view message(code: int): str = status_message(code)
view is_redirect(code: int): bool = is_redirect_code(code)
view is_empty(code: int): bool = is_empty_code(code)
view is_retry(code: int): bool = is_retry_code(code)
view classify(code: int): record = classify_status(code)

state ready {
  on lookup(code: int) -> done(classify_status(code))
}

final state done(info)
