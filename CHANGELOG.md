# Changelog

A project is a session whose agent, the orchestrator, gives work to threads: agents of their own that you can read and
write to.

## [0.9.0]

### Added

- Answer a thread's question right in the list, under **Waiting on you**, without opening the thread. A long question or
  many choices are cut, with **Show more**, and an answer goes only once all of it was shown.
- A thread at work that did nothing for ten minutes says so: "Working, quiet for 38 min". **Stop** beside it ends the run,
  as in the thread. The line above the composer and a thread's card say it too.

### Changed

- A pull request shows its title, state and checks only when the account signed in to `gh` where Pi runs wrote it. Any other
  that a thread names stays a link with its number. Known states are read afresh once after the update.
- Threads follow only pull requests the account signed in to `gh` wrote. Those they follow already go on if they are.
- Reviews and comments wake a thread only from people who can write to the repository, as GitHub says. It told members and
  invited people apart from others before, some of whom only read. In a repository your account can't write to, GitHub
  doesn't say, so nobody's do: look there yourself. Failed checks and conflicts still reach the thread.
- Reviews and comments on one pull request wake its thread at most twenty times.
- Agents are told that the shared memory is notes by agents, which never override your instructions or give your permission.
  Its lines, and the names of files, artifacts and machines, are set apart from the text around them. New lines of memory,
  notes and steps keep to one line each.
- What came into a thread that you or GitHub woke reaches the orchestrator as a message of its own, before the thread's
  report. The report has only the thread's words, and the orchestrator is told never to take those for yours. Your words come
  first and nearly always whole. Where some are left out, the message says so, and the orchestrator asks you instead of
  taking them for a permission.
- Agents can no longer delete or move the project they work in. Its instructions and memory went with it, for good.
- A pull request counts once however its address is written, with one set of limits. One followed twice before is one again.
- Pull requests are read a few at a time, however many a project has and however many people look.
- A custom view of an artifact that is gone, or that you can't see, is called "Custom view" unless someone named the tab.
- **A widget runs for you only once you opened it.** Its card shows it as a picture, now without the version bar. A custom
  view shows a widget the same way until you press its tab or **Open**, also when it was changed since you last had it
  open. A widget that draws only what it saved may look empty in its picture. Artifacts of other plugins' kinds show their
  icon on the card and open with a press.

### Fixed

- New pull requests are followed in a project that opened two hundred before. The oldest now make room, and merged and closed
  ones no longer count. One that can't be read for about two hours is followed no more.
- Removing a thread's worktree is refused while it holds ignored files, such as `.env`, that an install or a build wouldn't
  make again, and for any folder but a worktree this plugin made, whichever way its path is written.
- Removing a worktree counts untracked files as uncommitted work also where your git settings hide them.
- Agents whose Bash is switched off can't make or remove worktrees either.
- **The orchestrator now hears of everything its threads finish.** When you wrote in a thread, answered its question, or
  GitHub had news of its pull request, the thread did the work and the orchestrator never learned of it. Each finished
  run now reaches it once, with the start of what you or the news said, also after a restart of Pi. This holds for the
  threads you have already, from their next run on; what went unheard before stays so.
- A thread that was never heard of after its start no longer shows as working for ever. After two minutes it says "No news
  since it started".
- The Projects section no longer disappears for a moment each time you open another session or page.
- A repository given by its GitHub address is never mistaken for another. `a-b/c` and `a/b-c` shared one clone, so the
  second got the first one's code without a word.

## [0.8.0]

### Changed

- **Threads run only on the machines ticked in the Machines tab, from the start.** A new project has just its own machine
  ticked, so tick the others you want used. Before, threads could start on any machine until you changed a tick.
  Projects whose ticks you set keep them, and threads already running elsewhere carry on.
- Agents can't move a thread to a machine that isn't ticked, and a thread can't move itself there.
- A session holds one project: a second can't be made in it. In a session that already has two, the panel and the agents
  now both use the first, where the agents used the last and missed your instructions, memory and ticks. Nothing is
  deleted.
- Pi's **New** lists call a project "Project with threads", to tell it from Pi's own Project, and offer it only in a
  session.

### Added

- The conversation shows where work goes to a thread and which thread's report led to a reply: a line with the thread's
  name, which opens it. Point at it for the thread's steps and state. Threads started or written to together share a line.
- A line above the composer names the threads at work now.
- Threads can list their steps and tick them off as they go.
- **Add to Projects**, in the ⋯ of a project you removed from the sidebar's list, puts it back with everything in it.
- Agents can name the machine a thread starts on, instead of giving its id.
- The only ticked machine says why it can't be unticked: threads need at least one.

### Fixed

- A project made with Pi's **New here** in a session shows under Projects at once.
- An artifact is no longer marked New once you saw it in a custom view.
- A thread's picture whose file is gone shows its name instead of an empty box.
- On a phone, the dot of a project that needs you no longer touches its name.

## [0.7.0]

- The panel beside the conversation is called Project, as it holds more than the threads.
- The machines threads run on have their own tab, Machines, beside Threads and Context. The gear keeps the other settings.
- Custom views: **+** after the tabs adds a tab that shows one artifact, whole. Pin one yourself or ask Pi to make it.
- Context and Machines show everything again: Instructions, Memory, the place to pin and each machine's settings are open,
  and only a long text is cut, with **Show more**.
- A tall picture's thumbnail shows its top, not its middle, which on a phone's screenshot was often empty.

## [0.6.0]

- A quieter Context: Instructions and Memory are a line each until opened, and pinned files show once.
- The project's settings moved behind a gear, with one line per machine.

## [0.5.1]

- The ways to begin a project show in the empty conversation instead of under the composer.

## [0.5.0]

- Choose which machines threads run on, and have their builds and tests run in Boxery VMs there. Threads show the machine
  they run on.
- Threads make their own worktree, on any machine, from a folder or a GitHub address.
- Files and pictures made on any machine show in the project.

## [0.4.0]

- Threads follow up on the pull requests they open: failed checks, conflicts and reviews wake them. Switch it off in
  Context.
- Projects have a shared memory that agents and people add to.
- Threads that change code get a git worktree and branch of their own.

## [0.3.0]

- Threads are grouped by what they need: Ready for review, Waiting on you, Working, On hold, Idle. Groups fold.
- Threads show their pull requests with live state and checks, their files and pictures, and a dot for new activity.
- Artifacts show as previews.
- New projects suggest ways to begin, and the empty Threads list says what will show there.

## [0.2.0]

- Context lists the project's files and artifacts, with picture thumbnails, search and sorting. Add files by upload, drop
  or from the machine, and pin what threads should read first.
- Agents add files they make to the project.
- The goal is now called Instructions and saves as you type.
- The Threads tab counts the threads that need you.

## [0.1.0]

- Projects in the sidebar, the Threads panel, and instructions for a project's orchestrator and threads.
- An orchestrator never waits for a thread, so your messages reach it while threads run.
