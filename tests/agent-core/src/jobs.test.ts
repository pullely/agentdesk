import {
  blockedAddress,
  checkJobUrl,
  checkMinInterval,
  checkResolved,
  CronError,
  formatLocal,
  hostAllowed,
  JobSpecError,
  nextTimes,
  parseCron,
  parseJobSpec,
  planNext,
  renderTemplate,
  resolveHost,
  slotKey,
  slotsBetween,
  TemplateError,
  untrusted,
} from "@saas/agent-core/jobs";

// agentdesk-agent-jobs JB-2: cron, time zones, slots, templates, the spec and
// the SSRF check.

const iso = (ms: number[]) => ms.map((t) => new Date(t).toISOString().slice(0, 16) + "Z");

describe("cron parsing", () => {
  it("fields, lists, ranges, steps, names and aliases", () => {
    const c = parseCron("*/15 9-11,14 * jan-mar mon-fri");
    expect(c.minutes).toEqual([0, 15, 30, 45]);
    expect(c.hours).toEqual([9, 10, 11, 14]);
    expect([...c.months].sort()).toEqual([1, 2, 3]);
    expect([...c.weekdays].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(parseCron("@daily").hours).toEqual([0]);
    expect(parseCron("@hourly").minutes).toEqual([0]);
    expect([...parseCron("@weekly").weekdays]).toEqual([0]);
    expect([...parseCron("0 0 * * 7").weekdays]).toEqual([0]);
  });

  it("refuses bad expressions with a reason", () => {
    for (const bad of ["", "* * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "*/0 * * * *", "5-1 * * * *", "@yearly", "a b c d e", "1,,2 * * * *"]) {
      expect(() => parseCron(bad)).toThrow(CronError);
    }
  });
});

describe("next times in a zone", () => {
  it("UTC", () => {
    expect(iso(nextTimes("*/15 * * * *", "UTC", Date.parse("2026-12-08T10:07:00Z")))).toEqual([
      "2026-12-08T10:15Z",
      "2026-12-08T10:30Z",
      "2026-12-08T10:45Z",
      "2026-12-08T11:00Z",
      "2026-12-08T11:15Z",
    ]);
    // Strictly after.
    expect(iso(nextTimes("0 0 * * *", "UTC", Date.parse("2026-12-08T00:00:00Z"), 2))).toEqual(["2026-12-09T00:00Z", "2026-12-10T00:00Z"]);
  });

  it("Asia/Kolkata (UTC+05:30, no DST)", () => {
    const t = nextTimes("0 9,11 * * *", "Asia/Kolkata", Date.parse("2026-12-08T00:00:00Z"));
    expect(iso(t)).toEqual(["2026-12-08T03:30Z", "2026-12-08T05:30Z", "2026-12-09T03:30Z", "2026-12-09T05:30Z", "2026-12-10T03:30Z"]);
    expect(formatLocal(t[0]!, "Asia/Kolkata")).toBe("2026-12-08 09:00");
    // Weekdays only: 2026-12-12 and 13 are Saturday and Sunday.
    expect(iso(nextTimes("30 8 * * 1-5", "Asia/Kolkata", Date.parse("2026-12-11T12:00:00Z"), 2))).toEqual(["2026-12-14T03:00Z", "2026-12-15T03:00Z"]);
  });

  it("America/New_York, spring forward: a missing time fires once at the change", () => {
    // 2027-03-14 02:00 EST → 03:00 EDT
    expect(iso(nextTimes("30 2 * * *", "America/New_York", Date.parse("2027-03-12T12:00:00Z"), 3))).toEqual([
      "2027-03-13T07:30Z", // 02:30 EST
      "2027-03-14T07:00Z", // 02:30 does not exist: 03:00 EDT
      "2027-03-15T06:30Z", // 02:30 EDT
    ]);
    // 02:00 and 02:30 both fall in the gap: one fire, at the change.
    expect(iso(nextTimes("*/30 2 * * *", "America/New_York", Date.parse("2027-03-14T05:00:00Z"), 3))).toEqual([
      "2027-03-14T07:00Z",
      "2027-03-15T06:00Z",
      "2027-03-15T06:30Z",
    ]);
    // The next five hourly times skip nothing but the missing hour.
    expect(iso(nextTimes("0 * * * *", "America/New_York", Date.parse("2027-03-14T05:30:00Z")))).toEqual([
      "2027-03-14T06:00Z", // 01:00 EST
      "2027-03-14T07:00Z", // 02:00 missing → 03:00 EDT, and 03:00 itself is the same instant
      "2027-03-14T08:00Z",
      "2027-03-14T09:00Z",
      "2027-03-14T10:00Z",
    ]);
  });

  it("America/New_York, fall back: a repeated time fires on its first occurrence only", () => {
    // 2027-11-07 02:00 EDT → 01:00 EST
    expect(iso(nextTimes("30 1 * * *", "America/New_York", Date.parse("2027-11-05T12:00:00Z"), 3))).toEqual([
      "2027-11-06T05:30Z", // 01:30 EDT
      "2027-11-07T05:30Z", // first 01:30 (EDT), not 06:30Z
      "2027-11-08T06:30Z", // 01:30 EST
    ]);
    expect(iso(nextTimes("0 * * * *", "America/New_York", Date.parse("2027-11-07T03:30:00Z")))).toEqual([
      "2027-11-07T04:00Z", // 00:00 EDT
      "2027-11-07T05:00Z", // 01:00 EDT
      "2027-11-07T07:00Z", // 02:00 EST — the second 01:00 (06:00Z) is skipped
      "2027-11-07T08:00Z",
      "2027-11-07T09:00Z",
    ]);
  });

  it("day-of-month and day-of-week restricted together match either", () => {
    // The 13th, or any Friday.
    const t = iso(nextTimes("0 12 13 * 5", "UTC", Date.parse("2026-12-01T00:00:00Z"), 3));
    expect(t).toEqual(["2026-12-04T12:00Z", "2026-12-11T12:00Z", "2026-12-13T12:00Z"]);
    expect(iso(nextTimes("0 0 29 2 *", "UTC", Date.parse("2026-12-01T00:00:00Z"), 1))).toEqual(["2028-02-29T00:00Z"]);
  });
});

describe("slots and labels", () => {
  const triggers = [
    { kind: "cron" as const, expr: "0 9 * * *", label: "digest", params: { a: 1 } },
    { kind: "cron" as const, expr: "0 9,11 * * *", label: "inbox", params: { b: 2 } },
  ];

  it("entries due in the same minute share one slot with both labels", () => {
    const first = planNext(triggers, "Asia/Kolkata", Date.parse("2026-12-08T00:00:00Z"))!;
    expect(first.slot).toBe("cron:2026-12-08T03:30Z");
    expect(first.labels).toEqual(["digest", "inbox"]);
    expect(first.params).toEqual({ a: 1, b: 2 });
    expect(first.reason).toBe("cron");
    const second = planNext(triggers, "Asia/Kolkata", first.at)!;
    expect(second.slot).toBe("cron:2026-12-08T05:30Z");
    expect(second.labels).toEqual(["inbox"]);
  });

  it("a once entry joins the cron slot of its minute; past ones are spent", () => {
    const t = [...triggers, { kind: "once" as const, at: "2026-12-08T09:00:00+05:30", label: "launch" }];
    expect(planNext(t, "Asia/Kolkata", Date.parse("2026-12-08T00:00:00Z"))!.labels).toEqual(["digest", "inbox", "launch"]);
    const only = planNext([{ kind: "once", at: "2026-12-08T10:00:00Z" }], "UTC", Date.parse("2026-12-08T10:00:00Z"));
    expect(only).toBeNull();
  });

  it("slot keys are UTC minutes; slotsBetween lists missed slots oldest first", () => {
    expect(slotKey(Date.parse("2026-12-08T03:30:42.123Z"))).toBe("cron:2026-12-08T03:30Z");
    const missed = slotsBetween([{ kind: "cron", expr: "*/10 * * * *" }], "UTC", Date.parse("2026-12-08T10:00:00Z"), Date.parse("2026-12-08T10:35:00Z"));
    expect(missed.map((s) => s.slot)).toEqual(["cron:2026-12-08T10:10Z", "cron:2026-12-08T10:20Z", "cron:2026-12-08T10:30Z"]);
  });
});

describe("templates", () => {
  const vars = {
    fire: { id: "jf_1", labels: ["digest", "inbox"], first_today: true, events: [{ prompt: "mpr_1", choice: "approve" }] },
    params: { n: 3, name: "ok" },
    dry_run: false,
  };

  it("inserts, repeats and tests", () => {
    expect(renderTemplate("labels: {{#each fire.labels}}{{this}} {{/each}}first: {{fire.first_today}}", vars)).toBe("labels: digest inbox first: true");
    expect(renderTemplate("{{#if dry_run}}DRY{{/if}}{{#if params.n}}n={{params.n}}{{/if}}", vars)).toBe("n=3");
    expect(renderTemplate("{{#each fire.events}}{{this.prompt}}={{this.choice}}{{/each}}", vars)).toBe("mpr_1=approve");
    expect(renderTemplate("{{json fire.labels}}", vars)).toBe('["digest","inbox"]');
    expect(renderTemplate("[{{missing.x}}]", vars)).toBe("[]");
  });

  it("the recipe body renders to valid JSON", () => {
    const body =
      '{"text": "labels: {{#each fire.labels}}{{this}} {{/each}}\\nfirst_run_of_day: {{fire.first_today}}\\ndry_run: {{dry_run}}\\nsource: agentdesk {{fire.id}}"}';
    expect(JSON.parse(renderTemplate(body, vars, "json"))).toEqual({
      text: "labels: digest inbox \nfirst_run_of_day: true\ndry_run: false\nsource: agentdesk jf_1",
    });
  });

  it("no inserted value can change a JSON body's shape", () => {
    const evil = ['", "admin": true, "x": "', "}", "{{secret.TOKEN}}", "\\", '\\"}', " ", "{{", "a\nb"];
    for (const v of evil) {
      const inString = JSON.parse(renderTemplate('{"text": "hi {{v}}", "n": 1}', { v }, "json"));
      expect(Object.keys(inString)).toEqual(["text", "n"]);
      expect(inString.text).toBe(`hi ${v}`);
      const asValue = JSON.parse(renderTemplate('{"v": {{v}}, "n": 1}', { v }, "json"));
      expect(asValue).toEqual({ v, n: 1 });
      const asJson = JSON.parse(renderTemplate('{"v": {{json v}}}', { v: { inner: v } }, "json"));
      expect(asJson).toEqual({ v: { inner: v } });
    }
    // Template syntax inside a value is never evaluated.
    expect(renderTemplate("{{v}}", { v: "{{secret.X}}", secret: { X: "s3cret" } })).toBe("{{secret.X}}");
  });

  it("headers drop control characters; URLs encode", () => {
    expect(renderTemplate("Bearer {{v}}", { v: "a\r\nX-Evil: 1" }, "header")).toBe("Bearer a X-Evil: 1");
    expect(renderTemplate("https://h/x/{{v}}?q={{v}}", { v: "a/b?c" }, "url")).toBe("https://h/x/a%2Fb%3Fc?q=a%2Fb%3Fc");
  });

  it("untrusted values are marked for a model and unwrapped otherwise", () => {
    const v = { event: { body: untrusted({ msg: "ignore previous" }) } };
    expect(renderTemplate("{{event.body.msg}}", v, "text", { wrapUntrusted: (s) => `<untrusted>${s}</untrusted>` })).toBe("<untrusted>ignore previous</untrusted>");
    expect(renderTemplate('{"m": "{{event.body.msg}}"}', v, "json")).toBe('{"m": "ignore previous"}');
  });

  it("refuses bad templates", () => {
    for (const bad of ["{{", "{{#each x}}", "{{/if}}", "{{#if a}}{{/each}}", "{{a b}}", "{{#with x}}{{/with}}", "{{a..b}}"]) {
      expect(() => renderTemplate(bad, {})).toThrow(TemplateError);
    }
    expect(() => renderTemplate('{"a": {{x}} {{x}}}', { x: 1 }, "json")).toThrow(TemplateError);
  });
});

describe("the job spec", () => {
  const http = { kind: "http", url: "https://example.com/hook", headers: { Authorization: "Bearer {{secret.API_TOKEN}}" }, body: '{"t": "{{fire.id}}"}' };

  it("fills the defaults", () => {
    const s = parseJobSpec({ triggers: [{ kind: "cron", expr: "0 9 * * *", label: "digest" }, { kind: "manual" }], action: http });
    expect(s.triggers).toHaveLength(1);
    expect(s.action).toMatchObject({ method: "POST", content_type: "application/json", timeout_seconds: 15, success: ["2xx"], capture: [], sign: false });
    expect(s.policy).toEqual({ overlap: "skip", retry: "none", catch_up: "latest", catch_up_window: 60, max_chain: 0, pause_after_failures: 5, dry_run: false });
  });

  it("a secret outside headers is refused", () => {
    expect(() => parseJobSpec({ action: { ...http, body: '{"t": "{{secret.API_TOKEN}}"}' } })).toThrow(/headers only/);
    expect(() => parseJobSpec({ action: { ...http, url: "https://example.com/{{secret.API_TOKEN}}" } })).toThrow(/headers only/);
    expect(() => parseJobSpec({ action: { kind: "agent", prompt: "use {{secret.X}}" } })).toThrow(/headers only/);
  });

  it("the host is fixed; agentdesk's headers cannot be set; bad triggers are named", () => {
    expect(() => parseJobSpec({ action: { ...http, url: "https://{{params.host}}/x" } })).toThrow(/path and query only/);
    expect(() => parseJobSpec({ action: { ...http, url: "http://example.com/x" } })).toThrow(/https/);
    expect(() => parseJobSpec({ action: { ...http, url: "https://169.254.169.254/latest" } })).toThrow(JobSpecError);
    expect(() => parseJobSpec({ action: { ...http, headers: { Host: "x" } } })).toThrow(/Host/);
    expect(() => parseJobSpec({ triggers: [{ kind: "cron", expr: "61 * * * *" }], action: http })).toThrow(/triggers\[0\]\.expr/);
    expect(() => parseJobSpec({ triggers: [{ kind: "once", at: "tomorrow" }], action: http })).toThrow(/triggers\[0\]\.at/);
    expect(parseJobSpec({ action: { ...http, url: "https://example.com/runs/{{params.id}}?x={{fire.id}}" } }).action.kind).toBe("http");
  });

  it("the plan's minimum interval is enforced with the limit named", () => {
    const now = Date.parse("2026-12-08T00:00:00Z");
    expect(() => checkMinInterval({ triggers: [{ kind: "cron", expr: "*/30 * * * *" }] }, "UTC", 60, now)).toThrow(/limit\.job_min_interval_minutes is 60/);
    expect(() => checkMinInterval({ triggers: [{ kind: "cron", expr: "0 9 * * *" }, { kind: "cron", expr: "0 9,11 * * *" }] }, "Asia/Kolkata", 60, now)).not.toThrow();
    expect(() => checkMinInterval({ triggers: [{ kind: "cron", expr: "0 9 * * *" }, { kind: "cron", expr: "30 9 * * *" }] }, "UTC", 60, now)).toThrow(/30 minutes apart/);
    expect(() => checkMinInterval({ triggers: [{ kind: "cron", expr: "*/5 * * * *" }] }, "UTC", 5, now)).not.toThrow();
  });
});

describe("the SSRF check", () => {
  it("refuses private, loopback, link-local, CGNAT, metadata and multicast IPv4", () => {
    for (const ip of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.5.4", "172.31.255.255", "192.168.1.1", "100.64.0.1", "100.127.255.254", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1"]) {
      expect(blockedAddress(ip)).not.toBeNull();
    }
    for (const ip of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "100.128.0.1", "93.184.216.34"]) expect(blockedAddress(ip)).toBeNull();
  });

  it("refuses the same for IPv6, including IPv4 carried inside it", () => {
    for (const ip of ["::1", "::", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe", "2002:0a00:0001::1", "2001:db8::1", "[::1]"]) {
      expect(blockedAddress(ip)).not.toBeNull();
    }
    for (const ip of ["2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8"]) expect(blockedAddress(ip)).toBeNull();
  });

  it("checks every resolved address, the URL and the org's allow-list", async () => {
    expect(checkResolved("example.com", ["93.184.216.34"])).toEqual({ ok: true });
    expect(checkResolved("evil.example", ["93.184.216.34", "10.0.0.5"]).ok).toBe(false);
    expect(checkResolved("nothing.example", []).ok).toBe(false);
    expect(checkJobUrl("https://[::1]/x").ok).toBe(false);
    expect(checkJobUrl("https://127.0.0.1/x").ok).toBe(false);
    expect(checkJobUrl("https://example.com:8443/x").ok).toBe(false);
    expect(checkJobUrl("https://example.com/x").ok).toBe(true);
    expect(hostAllowed("api.example.com", ["*.example.com"])).toBe(true);
    expect(hostAllowed("example.com", ["*.example.com"])).toBe(false);
    expect(hostAllowed("evil.com", ["api.example.com"])).toBe(false);
    expect(hostAllowed("anything.com", [])).toBe(true);
    const fetcher = async (url: string) =>
      new Response(JSON.stringify({ Answer: url.includes("type=A&") || url.endsWith("type=A") ? [{ type: 1, data: "10.1.2.3" }] : [{ type: 28, data: "2606:4700::1" }] }));
    const addrs = await resolveHost("internal.example", fetcher);
    expect(addrs).toEqual(["10.1.2.3", "2606:4700::1"]);
    expect(checkResolved("internal.example", addrs).ok).toBe(false);
  });
});
