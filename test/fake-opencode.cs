// Test double for the real opencode CLI, compiled on the fly by test/integration.js.
// Mimics `opencode run --format json` enough to exercise the Agent Deck engine:
// session resume, tool metadata, token steps, failures, slow turns and a hold mode
// that spawns a child process so tree-kill can be verified.
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

class FakeOpencode
{
    static string Esc(string s)
    {
        if (s == null) return "";
        StringBuilder b = new StringBuilder();
        foreach (char c in s)
        {
            if (c == '"') b.Append("\\\"");
            else if (c == '\\') b.Append("\\\\");
            else if (c == '\n') b.Append("\\n");
            else if (c == '\r') b.Append("\\r");
            else if (c == '\t') b.Append("\\t");
            else if (c < 32) b.Append("\\u" + ((int)c).ToString("x4"));
            else b.Append(c);
        }
        return b.ToString();
    }

    static void Emit(string line)
    {
        Console.Out.WriteLine(line);
        Console.Out.Flush();
    }

    static long Now()
    {
        return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
    }

    static void StepStart(string ses)
    {
        Emit("{\"type\":\"step_start\",\"timestamp\":" + Now() + ",\"sessionID\":\"" + Esc(ses) + "\",\"part\":{\"type\":\"step-start\"}}");
    }

    static void ToolDone(string ses, string id, string tool, string inputJson, string output, int exit, long durMs)
    {
        long end = Now();
        long start = end - durMs;
        Emit("{\"type\":\"tool_use\",\"timestamp\":" + end + ",\"sessionID\":\"" + Esc(ses) + "\",\"part\":{\"type\":\"tool\",\"tool\":\"" + Esc(tool) + "\",\"id\":\"" + Esc(id) +
            "\",\"state\":{\"status\":\"completed\",\"input\":" + inputJson + ",\"output\":\"" + Esc(output) + "\",\"metadata\":{\"exit\":" + exit +
            "},\"time\":{\"start\":" + start + ",\"end\":" + end + "}}}}");
    }

    static void ToolRunning(string ses, string id, string tool, string inputJson)
    {
        Emit("{\"type\":\"tool_use\",\"timestamp\":" + Now() + ",\"sessionID\":\"" + Esc(ses) + "\",\"part\":{\"type\":\"tool\",\"tool\":\"" + Esc(tool) + "\",\"id\":\"" + Esc(id) +
            "\",\"state\":{\"status\":\"running\",\"input\":" + inputJson + ",\"time\":{\"start\":" + Now() + "}}}}");
    }

    static void Text(string ses, string text)
    {
        Emit("{\"type\":\"text\",\"timestamp\":" + Now() + ",\"sessionID\":\"" + Esc(ses) + "\",\"part\":{\"type\":\"text\",\"text\":\"" + Esc(text) + "\"}}");
    }

    static void StepFinish(string ses, int input, int output, int reasoning, int cacheRead, double cost)
    {
        Emit("{\"type\":\"step_finish\",\"timestamp\":" + Now() + ",\"sessionID\":\"" + Esc(ses) + "\",\"part\":{\"type\":\"step-finish\",\"tokens\":{\"input\":" + input +
            ",\"output\":" + output + ",\"reasoning\":" + reasoning + ",\"cache\":{\"read\":" + cacheRead + ",\"write\":0}},\"cost\":" +
            cost.ToString("0.0###", System.Globalization.CultureInfo.InvariantCulture) + "}}");
    }

    static void Error(string ses, string message)
    {
        Emit("{\"type\":\"error\",\"timestamp\":" + Now() + ",\"sessionID\":\"" + Esc(ses) + "\",\"error\":{\"message\":\"" + Esc(message) + "\"}}");
    }

    static string FirstLine(string s)
    {
        if (s == null) return "";
        int i = s.IndexOf('\n');
        string line = i >= 0 ? s.Substring(0, i) : s;
        return line.Trim();
    }

    static void AppendEnv(string envName, string line)
    {
        string p = Environment.GetEnvironmentVariable(envName);
        if (string.IsNullOrEmpty(p)) return;
        try
        {
            File.AppendAllText(p, line + "\n", Encoding.UTF8);
        }
        catch (Exception)
        {
            // best effort
        }
    }

    static int ParseMs(string prompt, string key, int fallback)
    {
        int idx = prompt.IndexOf(key);
        if (idx < 0) return fallback;
        int i = idx + key.Length;
        int j = i;
        while (j < prompt.Length && char.IsDigit(prompt[j])) j++;
        int val;
        if (j > i && int.TryParse(prompt.Substring(i, j - i), out val)) return val;
        return fallback;
    }

    static int Main(string[] args)
    {
        // Keep accent-free ASCII output stable on every console code page.
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch (Exception) { }

        string prompt = args.Length > 0 ? args[args.Length - 1] : "";
        string sessionArg = null;
        string title = "";
        for (int i = 0; i < args.Length - 2; i++)
        {
            if (args[i] == "--session") sessionArg = args[i + 1];
            if (args[i] == "--title" && i + 1 < args.Length) title = args[i + 1];
        }
        bool followUp = !string.IsNullOrEmpty(sessionArg);
        string ses = followUp ? sessionArg : "ses_fake_" + Process.GetCurrentProcess().Id.ToString("x") + "_" + Math.Abs(Guid.NewGuid().GetHashCode()).ToString("x");
        AppendEnv("FAKE_OPENCODE_LOG", "INVOKE pid=" + Process.GetCurrentProcess().Id + " followUp=" + (followUp ? "1" : "0") + " session=" + (sessionArg ?? "-") + " arg=" + FirstLine(prompt).Replace("\r", "") + " title=" + title + " cwd=" + Directory.GetCurrentDirectory());

        if (followUp)
        {
            string op = prompt;
            string marker = "Follow-up from the operator:\n";
            int mi = prompt.IndexOf(marker);
            if (mi >= 0) op = prompt.Substring(mi + marker.Length);
            AppendEnv("FAKE_OPENCODE_LOG", "FOLLOWUP session=" + sessionArg + " op=" + FirstLine(op).Replace("\r", ""));

            if (op.Contains("FOLLOWUP_FAIL"))
            {
                StepStart(ses);
                Error(ses, "fake follow-up failed on purpose");
                return 1;
            }

            int delay = ParseMs(op, "FOLLOWUP_MS=", 250);
            Thread.Sleep(delay);
            StepStart(ses);
            Text(ses, "Follow-up reply: " + FirstLine(op));
            StepFinish(ses, 500, 100, 10, 200, 0.002);
            return 0;
        }

        if (prompt.Contains("HOLD"))
        {
            StepStart(ses);
            int childPid = 0;
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", "/c ping -n 90 127.0.0.1 > nul");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                Process child = Process.Start(psi);
                if (child != null) childPid = child.Id;
            }
            catch (Exception)
            {
                // ignore
            }
            AppendEnv("FAKE_OPENCODE_PIDFILE", "HOLD pid=" + Process.GetCurrentProcess().Id + " child=" + childPid);
            ToolRunning(ses, "call_fake_hold", "shell", "{\"command\":\"sleep 90\"}");
            StepFinish(ses, 100, 20, 0, 0, 0.001);
            Thread.Sleep(60000);
            Text(ses, "HOLD finished");
            StepFinish(ses, 100, 20, 0, 0, 0.001);
            return 0;
        }

        if (prompt.Contains("FAILNOW"))
        {
            StepStart(ses);
            ToolDone(ses, "call_fake_fail", "shell", "{\"command\":\"exit 2\"}", "boom\r\n", 2, 120);
            Error(ses, "fake task failed on purpose");
            return 2;
        }

        int slowMs = ParseMs(prompt, "SLOW_MS=", prompt.Contains("SLOW") ? 900 : 0);
        if (slowMs > 0) Thread.Sleep(slowMs);

        StepStart(ses);
        AppendEnv("FAKE_OPENCODE_LOG", "SESSION " + ses);

        ToolDone(ses, "call_fake_shell_" + Guid.NewGuid().ToString("N").Substring(0, 6), "shell",
            "{\"command\":\"echo fake-ok\"}", "fake-ok\r\n", 0, 203);

        if (prompt.Contains("WEB"))
        {
            ToolDone(ses, "call_fake_web", "webfetch", "{\"url\":\"https://example.com\",\"format\":\"text\"}",
                "Example Domain\n\nThis domain is for use in illustrative examples.", 0, 350);
        }

        if (prompt.Contains("WRITE"))
        {
            File.WriteAllText(Path.Combine(Directory.GetCurrentDirectory(), "agent-note.txt"), "fresh note from the agent\n");
            string readme = Path.Combine(Directory.GetCurrentDirectory(), "README.md");
            if (File.Exists(readme))
            {
                File.AppendAllText(readme, "\nagent edit line\n");
            }
        }

        string reply = "Fake reply for: " + FirstLine(prompt) + "\n\n" +
            "- item one with **bold** and `inline <code>`\n" +
            "- second item with [docs](https://example.com)\n\n" +
            "```js\nconst x = 1 < 2 && \"ok\";\n```\n\n" +
            "Raw html <script>window.__pwned = 1;</script> and [bad](javascript:alert(1)) stay inert.";
        Text(ses, reply);

        // A second tool card with a failing exit code for UI verification.
        if (prompt.Contains("FAILTOOL"))
        {
            ToolDone(ses, "call_fake_bad_" + Guid.NewGuid().ToString("N").Substring(0, 6), "shell",
                "{\"command\":\"node -e exit(3)\"}", "error: exit 3\r\n", 3, 87);
        }

        StepFinish(ses, 1200, 300, 40, 800, 0.0123);
        return 0;
    }
}
