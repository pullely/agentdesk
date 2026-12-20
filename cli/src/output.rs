//! Human tables and `--json` output.

use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Human,
    Json,
}

pub struct Out {
    pub mode: Mode,
}

impl Out {
    pub fn json(&self) -> bool {
        self.mode == Mode::Json
    }

    /// Print a value as pretty JSON (always used in `--json` mode).
    pub fn value(&self, v: &Value) {
        println!(
            "{}",
            serde_json::to_string_pretty(v).unwrap_or_else(|_| v.to_string())
        );
    }

    /// A list: a table of `cols` (header, dotted path) in human mode, the array in JSON mode.
    pub fn table(&self, rows: &Value, cols: &[(&str, &str)], empty: &str) {
        if self.json() {
            return self.value(rows);
        }
        let items: Vec<&Value> = match rows {
            Value::Array(a) => a.iter().collect(),
            Value::Null => vec![],
            other => vec![other],
        };
        if items.is_empty() {
            println!("{empty}");
            return;
        }
        print!("{}", render_table(&items, cols));
    }

    /// One record: `key: value` lines in human mode.
    pub fn record(&self, v: &Value, fields: &[(&str, &str)]) {
        if self.json() {
            return self.value(v);
        }
        let width = fields.iter().map(|(h, _)| h.len()).max().unwrap_or(0);
        for (header, path) in fields {
            println!("{:width$}  {}", header, cell(pick(v, path)), width = width);
        }
    }

    /// A one-line confirmation in human mode; the value in JSON mode.
    pub fn done(&self, v: &Value, line: &str) {
        if self.json() {
            self.value(v);
        } else {
            println!("{line}");
        }
    }
}

/// Follow a dotted path (`a.b.0.c`) into a JSON value.
pub fn pick<'a>(v: &'a Value, path: &str) -> &'a Value {
    let mut cur = v;
    for part in path.split('.').filter(|p| !p.is_empty()) {
        cur = match cur {
            Value::Object(m) => m.get(part).unwrap_or(&Value::Null),
            Value::Array(a) => part
                .parse::<usize>()
                .ok()
                .and_then(|i| a.get(i))
                .unwrap_or(&Value::Null),
            _ => &Value::Null,
        };
    }
    cur
}

pub fn cell(v: &Value) -> String {
    match v {
        Value::Null => "-".into(),
        Value::String(s) => one_line(s, 60),
        Value::Bool(b) => {
            if *b {
                "yes".into()
            } else {
                "no".into()
            }
        }
        Value::Number(n) => n.to_string(),
        Value::Array(a) => {
            let parts: Vec<String> = a.iter().map(cell).collect();
            one_line(&parts.join(", "), 60)
        }
        Value::Object(_) => one_line(&v.to_string(), 60),
    }
}

fn one_line(s: &str, max: usize) -> String {
    let flat: String = s
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let flat = flat.trim();
    if flat.chars().count() > max {
        let cut: String = flat.chars().take(max - 1).collect();
        format!("{cut}…")
    } else {
        flat.to_string()
    }
}

pub fn render_table(items: &[&Value], cols: &[(&str, &str)]) -> String {
    let rows: Vec<Vec<String>> = items
        .iter()
        .map(|it| cols.iter().map(|(_, p)| cell(pick(it, p))).collect())
        .collect();
    let mut widths: Vec<usize> = cols.iter().map(|(h, _)| h.chars().count()).collect();
    for r in &rows {
        for (i, c) in r.iter().enumerate() {
            widths[i] = widths[i].max(c.chars().count());
        }
    }
    let line = |cells: Vec<String>| -> String {
        let mut s = String::new();
        for (i, c) in cells.iter().enumerate() {
            if i + 1 == cells.len() {
                s.push_str(c);
            } else {
                let pad = widths[i] - c.chars().count();
                s.push_str(c);
                s.push_str(&" ".repeat(pad + 2));
            }
        }
        s.trim_end().to_string() + "\n"
    };
    let mut out = line(cols.iter().map(|(h, _)| h.to_uppercase()).collect());
    for r in rows {
        out.push_str(&line(r));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn picks_nested_paths() {
        let v = json!({"a": {"b": [{"c": 3}]}});
        assert_eq!(pick(&v, "a.b.0.c"), &json!(3));
        assert_eq!(pick(&v, "a.x"), &Value::Null);
    }

    #[test]
    fn renders_aligned_tables() {
        let a = json!({"id": "prj_1", "name": "Inbox Ops", "live": true});
        let b = json!({"id": "prj_22", "name": "Release\nDigest", "live": false});
        let t = render_table(
            &[&a, &b],
            &[("id", "id"), ("name", "name"), ("live", "live")],
        );
        assert_eq!(t, "ID      NAME            LIVE\nprj_1   Inbox Ops       yes\nprj_22  Release Digest  no\n");
    }
}
