# FieldWind install

[한국어](README.md) | **English**

Install files for using Claude Code as an app on an Android phone.
(Claude Code runs inside Termux, and the FieldWind app shows its screens.)

> The previous name was **Pocket Code**. Because a commercial app has the same name, it was renamed FieldWind on 2026-12-14. Apps and bridges already installed update as usual.
This is an unofficial personal project, not affiliated with Anthropic.

The app, the installer and the guides are in English when the phone's language is not Korean. You can also pick the language in the app under Settings and tools > Language · 언어.


> **New to programming?** There is a beginner install guide in Korean ([docs/EASY.md](docs/EASY.md)), and the app has an **easy mode** with starter examples. (A paid Claude subscription is needed.)


> **Doing it by hand** (Korean): [from a server log to a server fix](docs/MANUAL-FLOW.md) — SFTP log, errors only, EUC-KR source edit, build and jump to the error line, svn/git commit, server config with backup and check.

## Videos

The videos are in Korean.

- [A customer outage: finding the cause with a phone, no laptop](https://www.youtube.com/shorts/qmznwC3Rwlg) (vertical, 1:30): reads the received log and sources to find the cause, fixes it after approval, then a Maven build and tests
- [Reviewing a team assignment with only a phone](https://www.youtube.com/watch?v=LHTUYQlf790) (horizontal, 1:39): on a monitor with Samsung DeX, compares the assignment brief with the report, fixes errors in a teammate's code and improves the report

## Documents (PDF)

- [FieldWind Introduction: How It Works, What Is Different, Use Cases](docs/FieldWind-intro-en.pdf) (15 pages): how it runs inside the phone, how it differs from the official Claude app, examples from real work, and why a phone is fast enough for development
- Install in pictures, Korean: [INSTALL-PHOTOS.md](docs/INSTALL-PHOTOS.md) (17 phone screenshots, from the app download to sign-in, about 15 minutes)
- Security notes for a company review, one page, Korean: [SECURITY.md](docs/SECURITY.md) (where data goes, what stays on the phone, what runs on servers, what the company decides)
- [FieldWind User Guide](docs/FieldWind-user-guide-en.pdf) (52 pages): from installation through each screen, handing conversations to and from a PC, and troubleshooting, with screenshots
- Korean: [FieldWind 소개](docs/FieldWind-intro.pdf) (13 pages), [FieldWind 사용자 가이드](docs/FieldWind-user-guide.pdf) (37 pages)

## The easiest way: install the app first

1. Open this page in the phone's browser, tap [`FieldWind.apk`](FieldWind.apk) → Download, and install it.
2. Open the FieldWind app; the **setup assistant** appears.
   - [Download and install Termux] → the app downloads Termux, checks it, then installs it.
   - [Copy the install command and open Termux] → long-press the Termux screen, paste, Enter.
3. When installation finishes, the app connects by itself. Add Java/Python later under the app's **Settings and tools → Developer tools**.

## Manual install (3 steps)

**1. Install Termux**
The Play Store version is outdated and does not work. Get it here:
- GitHub: https://github.com/termux/termux-app/releases/latest → `termux-app_..._arm64-v8a.apk` (most phones)
- or F-Droid: https://f-droid.org/packages/com.termux/

**2. Open Termux, paste the line below and press Enter**
(Opening this page in the phone's browser and tapping the copy button on the right is easiest. Long-press the Termux screen to paste.)

```
curl -fsSL https://raw.githubusercontent.com/ending1/fieldwind-install/main/install.sh | bash
```

During installation it asks:
- Extra developer tools (several separated by commas, like `1,4`)
  - `1` Java 21 (LTS) + Maven
  - `2` Java 25 (LTS) + Maven
  - `3` Python 3
  - `4` Java code completion (for the editor; includes Java 21 if there is no Java)
  - `0` none
  - JavaScript/TypeScript (Node.js) and code completion for Python, JS and TS are included by default.
- Allow access to phone storage → [Allow] in the permission dialog
- Install the FieldWind app → [Install] on the install screen

**3. Open the FieldWind app**
The first time, it asks for the "Run commands in Termux environment" permission. Tap [Allow].
If you are not signed in, the "Claude account" screen appears right away. Tap [Sign in with Claude subscription] → [Open browser], sign in, then copy the code shown in the browser and paste it into the app. Later you can check or sign in again under "Claude account" at the bottom of the left menu.

## How it runs: standard mode and Ubuntu mode

From bridge 0.40.0 the installer sets up **standard mode**, which runs directly in Termux without Ubuntu. It does not ask. Install **Ubuntu mode** only when you really need Ubuntu (proot); see "Switching modes" below. A phone that is already set up keeps its mode when you reinstall.

| | Standard mode (Termux) | Ubuntu mode (optional) |
|---|---|---|
| How it runs | Runs directly in Termux without Ubuntu | Installs Ubuntu inside Termux and runs there |
| Speed | Search, file lists and git 10-30× faster (measured on the same phone) | Normal |
| Space needed | Claude Code about 400 MB + tools | About 1.5 GB (+ about 0.5 GB for Java) |
| Java | 21, 25 + JDK 8 (Temurin for Linux, run through glibc) + compiling for Java 6 (`javac6`) | 8, 21, 25 (+ compiling for Java 6) |
| Installing packages | `pkg install` | `apt install` |
| When to use | Usually all you need | When you need programs prebuilt for Linux |

- Standard mode starts Anthropic's Linux build of Claude Code with Termux's glibc and a small launcher. The launcher is from [claude-code-android](https://github.com/ferrumclaudepilgrim/claude-code-android) (MIT), built from source and kept in [`native/`](native/) with its sources and license. It is not an officially supported way, so a new Claude Code version could break it; that is why the installer pins the version and runs a start check.
- Programs prebuilt for Linux (binaries inside some npm or pip packages, for example) may not run in standard mode. Use Ubuntu mode for those.
- Standard mode's JDK 8 runs Temurin 8 (Linux arm64) the same way as Claude Code. Java 8 programs and tests run on a real Java 8, and after `jdk 8` Maven works as usual. Pick **5) Java 8 + compiling for Java 6** in the install menu. Child programs started from a program on JDK 8 may fail to run `#!/usr/bin/env` scripts.
- **Switching modes**: run the install command with `POCKET_MODE=ubuntu` (Ubuntu mode) or `POCKET_MODE=native` (standard mode). Conversations, sign-in and project folders are not moved (the old side is kept, not deleted). Sign in again in the app.
  ```
  curl -fsSL https://raw.githubusercontent.com/ending1/fieldwind-install/main/install.sh | POCKET_MODE=ubuntu bash
  ```
- Which mode you are on: the app's **Health check > How it runs**, or `pocket-bridge mode` in Termux.

## Handing sessions to and from a PC

Continue on the phone a conversation you had in Claude Code on the PC, or continue on the PC one you had on the phone. The changed sources travel with the conversation. (Same Wi-Fi since bridge 0.28.0, git repository since 0.75.0)

### Which way to use?

| | Same Wi-Fi | git repository |
|---|---|---|
| When | The PC and the phone are on the same Wi-Fi | They are apart, or the company Wi-Fi blocks connections between devices |
| Good for | Fast, nothing to set up | Works anywhere; the receiving side can pick it up later |
| Setup | None | Enter the repository name once (each device's git sign-in is used) |

### One-time setup

1. **Get the tool on the PC**: run this in PowerShell on a PC with Node.js.
   ```powershell
   irm https://raw.githubusercontent.com/ending1/fieldwind-install/main/pocket-bridge/lib/handoff.js -OutFile $HOME/pocket-handoff.js
   ```
2. **The same project on both**: check out the same git or SVN repository on both the PC and the phone. Only the changes are sent, so the original must be on both sides.
3. **Only for the git repository way** (since bridge 0.75.0, no token):
   1. Create an empty private repository on GitHub (for example `fw-sessions`). Public repositories are not used.
   2. Both devices must be able to `git push` to it. The PC's usual git sign-in is enough; on the phone run `pkg install -y gh && (gh auth status || gh auth login) && gh auth setup-git` once in Termux (sign-in is skipped when already signed in; the first time it is a code entered in the phone's browser; in Ubuntu mode, `apt install gh` inside Ubuntu).
   3. Enter the same repository on both: on the phone in **Receive from PC → git repository**, on the PC with this command.
      ```powershell
      node $HOME/pocket-handoff.js setup <account>/fw-sessions
      ```
   - Saving checks write access and that the repository is private. Other git servers work too; enter a git address (`https://…`, `git@…`).
   - The fine-grained token and setup code (`ph1:…`) used up to 0.74 are no longer used. Saving the new setting also deletes the token file left on the device.

### ① PC → phone

First **close that conversation in Claude Code on the PC.**

**Same Wi-Fi**
1. **Phone**: open the project folder to receive into.
2. **Phone**: menu (☰) → **⇄ Receive from PC** next to Recent conversations → **Same Wi-Fi**. An address and a code appear.
3. **PC**: in the project folder, run the command shown on screen.
   ```powershell
   node $HOME/pocket-handoff.js <address> <code>
   ```
4. **PC**: pick the number of the conversation to send. The last number, **all sessions**, sends every conversation in that folder.
5. **Phone**: when "Received" appears, tap **Continue**.

**git repository**
1. **PC**: run this in the project folder and pick the conversation number. A **code** (12 characters, e.g. `K7QM-4XPA-R2D8`) is printed at the end.
   ```powershell
   node $HOME/pocket-handoff.js push
   ```
2. **Phone**: open the project folder to receive into.
3. **Phone**: menu (☰) → **⇄ Receive from PC** → **git repository** → **Receive** on the item → enter the code shown on the PC → **Receive** → **Continue**.

### ② Phone → PC

First **end that conversation on the phone** (conversation menu ⋯ > End session).

**Same Wi-Fi**
1. **Phone**: in the menu (☰), under Recent conversations, tap **⋯** on the conversation → **Send to PC** → **Same Wi-Fi**. An address and a code appear.
2. **PC**: in the project folder, run the command shown on screen, and type `y` when asked whether to receive.
   ```powershell
   node $HOME/pocket-handoff.js <address> <code>
   ```
3. **PC**: carry on.
   - **Claude desktop app**: open a new session in that project folder and type `/resume` in the box to pick the received conversation.
   - **Terminal**: run the command printed at the end.
     ```powershell
     claude --resume <conversation ID>
     ```

**git repository**
1. **Phone**: **⋯** on the conversation → **Send to PC** → **git repository** → **Upload to the repository**. The screen shows a code and a PC command that includes it.
2. **PC**: run the command from the screen in the project folder (without the code it asks for it). If several are waiting, pick a number, check the first request and type `y`.
   ```powershell
   node $HOME/pocket-handoff.js pull <first 8 of the conversation ID> --code <code>
   ```
3. **PC**: in the desktop app pick it with `/resume` in a new session's box; in a terminal carry on with the printed `claude --resume <conversation ID>`.

### Good to know

- **Do not continue the conversation on the sending side.** The two devices' histories would split. When you are done, send it back the other way. In the phone's list, a sent conversation is marked **Sent to PC**.
- **The receiving side refuses while the same conversation is running there.** End it first.
- **Received conversations do not show in the desktop app's sidebar right away.** Pick them from the `/resume` list in a new session's box, and the app continues them from then on (the PC marks them as terminal sessions when it receives them, which is why they appear in that list; since bridge 0.30.2).
- **Changes on the receiving side are not thrown away.** Separate changes there are kept in git stash (files identical to what was sent are just replaced), and if the two devices' commits have diverged it refuses. If you continued the conversation on the receiving side after sending, it is backed up before being overwritten.
- **What travels**: the conversation (paths inside it are adjusted to the receiving device's folder); for git, commits not on the remote, uncommitted changes and new files; for SVN, changed and deleted files.
- **Size limits**: 20 MB per file; 90 MB per transfer with the git repository way.
- **PC command options**: `--all` (every conversation in the folder), `--session <ID>` (one conversation), `--dir <folder>` (another project folder), `--code <code>` (the code, for pull), `--yes` (go ahead without asking).
- **Security**:
  - Same Wi-Fi encrypts with the code on screen, which works once within 10 minutes.
  - The git repository way encrypts every upload with a new one-time code and deletes it from the repository after receiving. The code is shown only on the sender's screen and never uploaded. Uploading the same conversation again replaces the earlier one, which its old code no longer opens.
  - The only plain text left in the repository: when, the sending device's name, the folder name, how many conversations, the size (the first request and the contents are encrypted).
  - FieldWind keeps no token. Each device's git signs in (Git Credential Manager on the PC, gh on the phone, and so on).
- **If it does not connect on company Wi-Fi**: that network blocks connections between devices. Use the git repository way.

## FAQ

- **It stopped halfway** → run the same command again and it continues. The log is `~/pocket-install.log` in Termux.
- **I want to add tools later** → pick them under **Developer tools** in the app menu, or run the same command again and pick the numbers you want. A first install asks only what the phone is for (documents and spreadsheets / making small tools / development) and then goes on without questions. Set them ahead with `POCKET_PURPOSE=office|make|dev` and `POCKET_TOOLS=...` before `bash`.
- **I want to send photos or files** → **＋** left of the message box → Camera / Photo / File. Photos are shrunk and sent with the message (up to 8 at a time); other files are uploaded to `~/pocket-inbox` and their paths added.
- **I want to update only the app and the bridge** → the app's left menu > **Update** (bridge first, then the app), or `pocket-bridge update` in Termux. Apt and developer tools are not installed again. This menu exists since app 0.5.0 and bridge 0.14.0 (on older versions, run the install command once more).
- **A new Claude model does not show / updating Claude Code** → app menu > **Update** > **Claude Code** (update the bridge first). Only versions tested with FieldWind are shown. It is about 350 MB, so Wi-Fi is better; after a cut or a cancel it goes on where it stopped. It switches only after the new version has started on the phone, and running conversations go on. In Ubuntu mode, run the install command again. (Since bridge 0.76.0)
- **Language** → the app follows the phone's language: Korean on a Korean phone, English on any other. Pick it yourself under Settings and tools > **Language · 언어** (Automatic, 한국어, English); notifications follow the same choice. The installer follows the phone's language too, or `FW_LANG=en` / `FW_LANG=ko` in front of `bash`. (Since app 0.11.0 and bridge 0.37.1)
- **App inspection (check the app screen without ADB)** → turn on Settings and tools > **App inspection**, and for an hour (30 minutes up to app 0.15.1) Claude on the phone can see this app's screen with the `fw-inspect` command (screenshots, reading text) and tap and type in it. You need neither a PC nor ADB to check a feature in the app while building it. Turning it on shows a warning and asks for the screen lock; it turns itself off after that time or when the app is reopened. Taps on approval cards are blocked, but not completely, so turn it on only for work that needs a look at the screen. (Since app 0.12.0 and bridge 0.38.0)
- **Browser (PC view)** → Settings and tools > **Browser** is a browser window of its own, apart from the app. The button at the top switches between **PC view** (looks like Chrome on a PC and lays pages out at PC width) and **Phone view**. Use it for web apps made for PCs, such as a company groupware, and put it beside the chat in split screen. Attachments go to the Download folder, and file uploads work. `localhost` links in the chat (a dev server on the phone) open there. With App inspection on, Claude can open a page in this window with `fw-inspect open <url> --pc` and check it. Sites with certificate errors are not opened; use **Open in Chrome** for those. (Since app 0.13.0 and bridge 0.39.0)
- **Fingerprint before approving** → risky requests (git push, rm -rf, commits, deleting database data, changing keys or settings) get a red border and a reason, and Allow asks for your fingerprint or screen lock first. Choose Risky approvals only (default), Every approval or Off under Settings and tools > **Fingerprint before approving**. Deny never needs it, and a notification for such a request shows only Deny. (Since app 0.10.1 and bridge 0.33.1)
- **Code completion** → open a file and tap **Edit**: Python and JavaScript/TypeScript get completion, descriptions (next to the list while typing, or **ⓘ** in the edit bar) and error underlines (the same language servers as VS Code). For Java, pick **4) Java code completion** at install or add it under the app's left menu > Developer tools (about 50 MB, includes Java 21 if there is no Java, 1-3 minutes to get ready the first time). Turn it off: editor ⋯ > Language server.
- **Voice input** → tap 🎤 in the message box and speak; the text fills in (uses the phone's speech recognition; asks for the microphone once). It is not sent by itself; check and fix it, then send. Without internet, download offline speech recognition for your language in the phone's settings.
- **Next request suggestions** → when Claude finishes, a likely next request (for example "run the tests") appears faintly in the empty box. Tap **↵** next to the box or swipe the box right (Tab on a keyboard) to put it in the box, then edit or send it. It is never sent by itself. Making suggestions sends one more short request per answer, so usage goes up a little; turn it off under **Next request suggestions** at the bottom of the permission mode sheet (it disappears from the screen right away; usage drops from new sessions). Short or simple conversations may get no suggestion. (Since bridge 0.27.0, swiping since 0.27.1)
- **Approval and completion notifications while using other apps** → allow notifications when you first open the app, and while it is in the background you are notified when Claude waits for approval or finishes. On Android 12 and later you can allow or deny right from the notification (unlock first on a locked screen); tapping it opens that conversation. If notifications are late or missing, tap the battery optimization exception in the left menu > **Health check**. (Since app 0.6.0 and bridge 0.16.0)
- **When something does not work: Health check** → the left menu > **Health check** looks at the bridge, internet, clock, Claude sign-in, usage, storage, memory, notifications, battery optimization and more at once, with buttons that fix what can be fixed. **Copy** gives you the result to paste when you ask for help.
- **Seeing and reverting Claude's changes** → tap **±** at the top of the conversation to see the files changed in it and what changed; each file can be reverted (files it created are moved to the trash, not deleted). Tapping your message also offers **Put files back as before this request**. The conversation stays as it is; only files are reverted, and Claude is told with your next message.
- **Closing sessions and deleting conversations** → long-press a row in the session list or tap **⋯** on the right for a menu. A running session has **Stop the work** (stops only what it is doing) and **End session** (the conversation stays under recent conversations and can be continued); a recent conversation has **Continue** and **Remove from list** (moves it to the trash for 30 days). Both have **Rename**; the new name is used in the list, the title and notifications (save it empty or tap **Original name** for the original). (Since bridge 0.16.1, renaming since 0.16.2)
- **Builds, language servers or conversations die with "Killed" for no reason** → since Android 12, the system kills background processes when there are many. FieldWind runs the bridge, Claude, language servers and builds together, so it hits this limit easily. Turn on the phone's **Settings > Developer options > Disable child process restrictions** (Developer options appear after tapping the build number seven times under Settings > About phone > Software information). The health check says the same. (Since bridge 0.31.9)
- **Worried Claude will not start after updating Termux packages (standard mode)** → when `pkg upgrade` or similar changes glibc, termux-exec or other parts it runs on, Claude is tested once the next time it starts. If it does not start, it switches to an earlier downloaded version that works; if none does, it tells you to run the install command again. The result is in the health check under **Claude start check**. (Since bridge 0.32.0)
- **What happens to conversations when the bridge restarts?** → sessions that were open continue by themselves when the bridge starts again (after an update or when Android stopped Termux). Work that was cut off is marked in the conversation, and approvals that were waiting are dropped. If the bridge stays off, the app starts it again within about 10 seconds (while the app is on screen, and while notification watching is on). (Since app 0.7.0 and bridge 0.17.0)
- **Tapping the same approval every time is tedious** → **Always allow…** on an approval card allows the rule Claude proposes (for example the same command) **for this session** or **in this folder** from now on. Session allowances end when the session restarts (bridge restarts included).
- **Finding earlier conversations** → type two or more characters in the search box at the top of the left menu; it searches the content, commands and file names of earlier conversations, and tapping a result continues it.
- **Handing sessions to and from a PC** → see [Handing sessions to and from a PC](#handing-sessions-to-and-from-a-pc) above.
- **Debugging (Python, JavaScript, TypeScript, Java)** → open a .py/.js/.ts/.java file and tap a line number for a red dot (breakpoint). Start with the editor's **⋯ > Debug run**; it stops at the breakpoint, and the debug bar below continues, steps over, into or out, or stops. Tap the bar for variables and watches, the console (evaluates expressions where it stopped), the call stack and program output. The first time there is a button to download the debugger (Python debugpy about 5 MB, JavaScript js-debug about 1.2 MB). Programs run as the same account as Claude. (Python since bridge 0.19.0, JavaScript/TypeScript since 0.20.0)
- **How do I run TypeScript?** → put the .js built with `tsc --sourceMap` (for example `out/main.js`) in "File to run" on the debug start screen, and breakpoints set in the .ts stop. Left empty, node runs the .ts directly (node 22.18 or later, except some syntax such as enum). The debugger does not attach on node 26 (node 22 recommended).
- **Can Java be debugged?** → yes (since bridge 0.21.0). The Java code helper (javals) is needed. Open a .java file and tap the editor's **⋯ > Debug run**; the Java language server finds the file's main class and classpath, builds and runs it. You can choose which installed JDK runs it, and pick the class to run when the file has no main. The first time there is a button to download the debugger (Microsoft java-debug, about 3.5 MB). A Maven project opened for the first time can take a few minutes to start. **Attach to port** attaches to a JVM started with `-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=*:5005` (a Tomcat on a company development server, for example). Disconnecting leaves that JVM running. Do not use it on production servers (it stops at breakpoints).
- **How do I ask Claude about the stopped state?** → when the debugger stops, "Debugger stopped · attach its state" appears above the message box. Tap it to preview the stop position, call stack and local variables, and confirm to put them in the box (editable before sending). Values of variables named like password, token, key or secret are masked with `***`. When the app is in the background and the program stops, you get a notification (since app 0.8.0).
- **How do I run SQL on a database?** → **Database** in the menu (☰) (since bridge 0.22.0). Connect to PostgreSQL, MySQL/MariaDB, Oracle, SQLite and other JDBC databases, run statements one at a time in the SQL editor and see results as a table (Ctrl+Enter runs; with several statements, only the one at the cursor). The first time there is a button to download the driver (PostgreSQL about 100 KB, MySQL about 1 MB, Oracle about 540 KB). Connections are **read-only** by default and open the database read-only too. With read-only off, every writing statement asks once more, changes apply only when you tap Commit, and roll back if not committed within 5 minutes (Commit and Rollback are buttons, not SQL statements). Passwords are saved only with "Save password" on. The **Tables** button shows tables and columns, and their structure can be pasted into the chat to ask Claude.
- **What about Oracle 11g and earlier, or Tibero?** → connect with JDBC. Get the Oracle driver jar (for example `ojdbc6.jar`) yourself and put it in `~/.pocket-sql/jdbc/` (the **Open jar folder** button on the connection editor opens it). Jars are not distributed. A JDK (for example Java 21) is needed, and a small helper program is compiled the first time.
- **/ commands** → type `/` in the message box for the available commands (`/compact`, `/context`, skills and so on). Pick with the arrows or Tab, then Enter.
- **Which account does Claude run as?** → (Standard mode runs as the Termux app's own account, not root, so **Allow all permissions** works right away. The rest is about Ubuntu mode.) On the phone it runs as a normal user (ubuntu) by default, so **Allow all permissions** can be used in the permission mode (Claude refuses that mode as root). Files can all be read and written as before, but root-only commands such as `apt install` fail; when such an install is needed, Claude asks you to run it in the app's terminal yourself. If root is really needed, change it for new sessions under **Account Claude runs as** in the permission mode sheet. The real protection boundary is Android's app isolation, not the account.
- **Stopping and starting the bridge** → in Termux, `pocket-bridge stop` / `pocket-bridge start` / `pocket-bridge status`
- **Space needed** → standard mode: Claude Code about 400 MB plus the tools you pick; Ubuntu mode: about 1.5 GB, about 0.5 GB more with Java.
- **Switching the JDK** → in Termux for standard mode, in Ubuntu for Ubuntu mode: `jdk` (list), `jdk 21` / `jdk 25` (switch). `mvn` follows the chosen JDK. After the first install the newest one you picked is the default; running the installer again or adding tools does not change the default JDK.
- **Installing without questions** → `curl -fsSL .../install.sh | POCKET_TOOLS=java21,python POCKET_YES=1 bash`

## What is in here

| File | Content |
|---|---|
| `install.sh` | The install script |
| `pocket-bridge/` | The server (Node.js) that connects Claude Code with the app on the phone, and its screens |
| `bridge.json` | Latest versions and file list read by the app's update menu |
| `bridge/`, `version.json` | The old location bridges 0.16 and earlier read when updating (fixed at 0.17.0; updating again from there brings the latest) |
| `FieldWind.apk` | The Android app |
| `native/` | Standard mode's launcher (sources, built files, MIT license) |
| `docs/` | Introduction and user guide (PDF, Korean and English) |

## License

[MIT](LICENSE). The scripts, bridge and app in this repository can be used, changed and redistributed freely.

Claude and Claude Code are trademarks of Anthropic. This is a personal project not affiliated with Anthropic; at install time it downloads the official CLI Anthropic distributes (in standard mode only the binary's loader path is changed so it runs in Termux). The launcher sources in `native/` follow the MIT licenses of George Taylor Buchanan and claude-code-android.

## Why I made it

Watching my wife handle encoding a 10-minute FHD video with ease on a Realme C53 (a low-cost Chinese phone), I realized phone processors have reached PC level, and it started with the thought: what about vibe coding on a phone?
