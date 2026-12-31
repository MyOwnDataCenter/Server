# Proposal: Add a Resource Manager to the main My Own Data Center server

**Decision for the founders:** Should the main server have the final say on whether a VM, system container or app can claim resources on a computer? I propose putting that responsibility inside `omarchyd`, the backend already running on the main server.

**This PR changes documentation only.** If we agree on the design, the first implementation would observe the fleet without changing how anything runs. The first operation we'd put under the manager's control is creating a VM on a computer the owner chooses.

## What changes when someone presses Create?

| Today | Proposed |
| --- | --- |
| The owner chooses a computer and presses **Create**. | Same screen, same choice. |
| After the existing permission checks, MODC hands the request to the VM manager. | **One new step here:** the Resource Manager checks competing requests and reserves room before the VM manager starts work. |
| The VM manager creates the machine locally or through the connector. | The same VM manager does the work. It also reports enough information for MODC to find that operation again after a restart. |
| The screen tells the owner creation has started. | If the connection drops, the owner can reopen the machine page and see what MODC has confirmed and what it's still checking. |

Owners wouldn't install another server, open a port or learn a new dashboard. Existing machines stay where they are. The main server would gain a local record of commitments and unfinished work. Joined computers would need connector support to recognize a repeated job safely.

**The cost:** if the main server is unreachable, new changes that need its approval wait. Running workloads don't need to contact the manager to keep running. SolverForge is an optional Docker container we'd add later, outside this decision path.

## Why this matters even on two computers

Imagine you're moving a photo library off a computer so you can replace its disk. You've checked the destination and there's room. While the files are copying, you open another tab and create a virtual machine on the same computer.

The VM screen can tell you how much disk space is free right now. What you need to know is how much of that space the photo library is about to use.

> **What I'd like to see on the VM screen**
>
> The photo library is moving to Oak. When it finishes, Oak will have 4 GiB left. This machine needs 8 GiB. Choose another computer or review the move.

That answer would be useful even if you only own two computers and always choose the destination yourself.

## Where we are today

The team has already explored placement. [Optimize where things run](https://github.com/MyOwnDataCenter/Server/pull/1481) suggested moves and let the owner open the existing Move screen with a destination selected. It shipped in 0.9.177 and [came out again in 0.9.178](https://github.com/MyOwnDataCenter/Server/blob/10f481ea9fd00fd0e61ef0ac151394a9fecb5bd5/web/src/changelog.ts#L71-L82). I'd keep one idea from that work: the owner should see the reason for a suggestion and decide whether to act on it.

This proposal starts a step earlier. Even when the owner knows exactly where everything belongs, how do two changes find out about each other?

| What My Own Data Center already does | What we'd add |
| --- | --- |
| [Joins computers](https://github.com/MyOwnDataCenter/Server/blob/10f481ea9fd00fd0e61ef0ac151394a9fecb5bd5/omarchyd/cluster.mjs#L502-L509) and [forwards work](https://github.com/MyOwnDataCenter/Server/blob/10f481ea9fd00fd0e61ef0ac151394a9fecb5bd5/omarchyd/server.mjs#L1300) to them | A shared record of what each computer can run, when it last reported and what we've promised it. |
| Has separate paths to [create a VM](https://github.com/MyOwnDataCenter/Server/blob/10f481ea9fd00fd0e61ef0ac151394a9fecb5bd5/omarchyd/machines.mjs#L1468-L1478), [create a system container](https://github.com/MyOwnDataCenter/Server/blob/10f481ea9fd00fd0e61ef0ac151394a9fecb5bd5/omarchyd/containers.mjs#L4715-L4732) and [install an app](https://github.com/MyOwnDataCenter/Server/blob/10f481ea9fd00fd0e61ef0ac151394a9fecb5bd5/omarchyd/apps.mjs#L5609-L5612) | A common check before any of those paths commits the same space or device. |
| [Checks guest moves](https://github.com/MyOwnDataCenter/Server/blob/10f481ea9fd00fd0e61ef0ac151394a9fecb5bd5/omarchyd/guest-move.mjs#L55) and [warns about folders that stay behind](https://github.com/MyOwnDataCenter/Server/blob/10f481ea9fd00fd0e61ef0ac151394a9fecb5bd5/omarchyd/moveWalk.mjs#L3) | A way to carry those checks through a sequence of changes and stop safely if the facts change. |

The photo library is an example of the decision we need to make, rather than a report of a reproduced bug.

## Where the code goes

The green box is the proposed addition. The main server already receives requests and routes them to the right workload manager. We'd put the shared check between those two jobs. The dashed branch is optional and comes later.

```mermaid
flowchart TB
    U[Owner via screen or assistant] -->|Request| A
    subgraph Main[Main server · omarchyd]
        A[Existing procedures and permission checks] --> M[NEW · Resource Manager]
        M <-->|Record and recover| D[(New job and reservation records)]
        M -->|Approved job| W[Existing workload managers]
        W -->|Report and verify| M
        W <-->|Local job and result| L[Local runtime]
        W <-->|Remote job and result| C[Existing connector path]
    end
    C <-->|Job ID and status| H[Joined computer · agent and runtime]
    M -.->|Snapshot and goals| P[Later · SolverForge in Docker]
    P -.->|Suggestion only| M
    style M fill:#d1fae5,stroke:#047857,color:#064e3b,stroke-width:3px
    style P fill:#fef3c7,stroke:#b45309,color:#78350f,stroke-dasharray:5 4
```

The manager owns the answer to **“May this change go ahead now?”** The existing workload managers own **“How do I do it on this computer?”** A VM manager still understands disk images and attached devices. The app manager still knows which folders travel with an app. Both can refuse an operation if a local check fails.

### Which parts of the repository would change?

The paths below are relative to the repository root. `omarchyd/resource-manager/` is a proposed new directory. The other paths exist today.

| Area | Proposed change | What stays there |
| --- | --- | --- |
| `omarchyd/server.mjs` | Start one manager on the main server. Pass it to the workload managers and recover outstanding jobs before accepting new commitments. | Existing procedure names, caller identity and permission checks. |
| **New:** `omarchyd/resource-manager/` | Combine inventory, check competing claims, record approvals and reservations under the backend's `dataDir`, and verify unfinished jobs. | The workload managers still own their runtime-specific configuration. |
| `omarchyd/machines.mjs` | Split VM creation into a read-only check and an execution step that requires an approved job. Return the VM identity and report progress. | Image selection, device checks and local or remote VM creation. |
| `omarchyd/connector.mjs` and `connector/agent.py` | Carry a job ID to the joined computer and let the main server ask what happened to it. | The existing connection and the host's right to refuse work. |
| `web/src/CreateMachine.tsx` and the machine page | Show conflicts and the status of unfinished work. Keep the VM ID separate from the operation ID. | The destination picker and the owner's Create action. |
| Later: `omarchyd/containers.mjs` and `omarchyd/apps.mjs` | Use the same reservations for container creation and app installation, then extend them to moves and other changes. | Incus and Podman operations, device checks and data handling. |

The web server in `server/` keeps forwarding requests. `omarchyd/cluster.mjs` keeps handling membership. Neither becomes a scheduler. We wouldn't put a second copy of the fleet's decision logic on each joined computer.

<details>
<summary>Trace the first change from the Create button to the host</summary>

1. [CreateMachine.tsx](https://github.com/MyOwnDataCenter/Server/blob/10f481ea9fd00fd0e61ef0ac151394a9fecb5bd5/web/src/CreateMachine.tsx#L391-L417) sends `machines.create` with the selected resources and, for a joined computer, its host ID. The [assistant](https://github.com/MyOwnDataCenter/Server/blob/10f481ea9fd00fd0e61ef0ac151394a9fecb5bd5/omarchyd/assistant/tools.mjs#L150) also targets `machines.create`.
2. Keep the [existing permission checks](https://github.com/MyOwnDataCenter/Server/blob/10f481ea9fd00fd0e61ef0ac151394a9fecb5bd5/omarchyd/server.mjs#L1037-L1049). Inside the VM procedure, have the provider calculate what the request needs before either the local or remote path can start changing the host.
3. **Insert the shared decision here.** The manager either returns a reason to stop or records the job and its claims together. Only the internal execution step accepts that approval. A flag supplied by a browser can't bypass the check.
4. The VM manager runs the approved step and reports what it observed. Preserve the existing VM `id` that the screen uses to save the chosen appearance. Use a separate operation ID to follow progress.

Before enabling each operation, check for internal callers such as scheduled tasks that might go straight to execution. They must obtain the same approval. Store only the facts needed for recovery. A VM request can include passwords and license keys, so saving the whole request would be unsafe.

</details>

### What the manager needs to remember

| Question | Example during the move |
| --- | --- |
| What did the owner approve? | Move Photos from Birch to Oak. Leave the attached archive on Birch. |
| What have the computers reported? | Birch still runs Photos. Oak last reported a partial copy. |
| What's in progress? | Oak has space set aside for the rest of the copy. Birch still holds the original. |

Keep these answers separate. An approval doesn't tell us the copy finished. A stale report doesn't tell us a computer is empty. If someone stops Photos by hand, show the difference and ask what to do. Automatically starting it again could interrupt the very maintenance they were doing.

Use a stable identity for Photos across the move. Later, if an owner asks for two copies of a service, each running copy needs its own identity under that service. Two copies of a web front end may be fine. Two writers to the same photo database could damage it. We'd need explicit support from the app before offering that choice.

## How much room is really left?

Suppose Oak has 12 GiB available on the target disk after the owner's safety margin. For this example the move needs 8 GiB, including temporary files, and the VM needs another 8 GiB on that same disk.

| Moment | Free on disk after margin | Still promised to the move | Available for new requests |
| --- | ---: | ---: | ---: |
| Before approval | 12 GiB | 0 GiB | 12 GiB |
| Move accepted | 12 GiB | 8 GiB | 4 GiB |
| Half copied and measured | 8 GiB | 4 GiB | 4 GiB |
| Copy verified | 4 GiB | 0 GiB | 4 GiB |

The middle row is easy to get wrong. Subtract the whole reservation from the latest reading and we count the copied files twice. Release it when the copy starts and we offer space that's already spoken for. Only reduce the outstanding amount when we can tie the progress to the same storage reading. If we can't, keep the conservative figure and explain why.

A few rules follow from that example:

- A preview holds nothing. At approval, check the latest facts and record the operation and its reservations together. If another request got there first, explain what changed.
- Account for the actual disk or shared storage pool. Two computers mounting the same share don't give us twice the space. If we can't identify the pool reliably, we can't promise capacity across those mounts.
- Keep the source allocation until the source really gives it up. A move can need room on both computers at once.
- Give exclusive devices one holder. Treat CPU averages as guidance for balancing. Decide separately how much memory to promise a stopped VM and how to account for a disk that grows as it's used.

The manager can coordinate the requests it sees. A person working directly on Oak can still fill the disk. The host needs to check again just before it writes, and the manager needs to refresh its records afterward.

## The reply that never arrives

Suppose Oak creates the VM and the connection drops before the main server hears back. The owner sees a spinner, closes the browser and tries again from a phone.

```mermaid
sequenceDiagram
    participant U as Owner
    participant M as Main server
    participant H as Oak
    U->>M: Create the VM on Oak
    M->>M: Save request, VM identity and reservation
    M->>H: Create VM for job A
    H->>H: Record job A and create the VM
    H--xM: Connection drops before the reply
    M-->>U: Waiting for Oak to confirm
    U->>M: Check the same request from the phone
    M->>H: Look up job A and the VM
    H-->>M: VM exists with the requested identity and disk
    M->>M: Record the VM and settle the reservation
    M-->>U: VM created on Oak
```

**A missing reply means we don't know the outcome.** Keep the reservation and show the outstanding operation on the machine page. Let the owner check again without submitting another create. Someone without access to the other workload should see how much capacity is unavailable without learning its name or owner.

<details>
<summary>What would make retries safe?</summary>

- Give a submission a stable request ID. Repeating the same request returns its operation. Reject reuse with different instructions. For a fresh submission from another device, surface conflicting work by workload identity and resource claims. A matching display name alone proves nothing.
- Save the approved instructions, caller, target, step ID and claims before dispatch. After a restart, recover unfinished steps from that record. Don't depend on the browser or a process timer.
- Have the executor remember accepted step IDs across restarts. If it crashes between creating the VM and recording success, look up the VM by the identity assigned before dispatch. If the executor can't establish what happened, pause for review.
- Retry only after establishing that the earlier attempt can't still take effect. An empty lookup while a command is in flight isn't enough. Reject superseded commands at the host. Older connectors that can't do this should advertise the limitation and stay out of automatic retries.
- Record who approved each change, which checks ran, what the host reported and what remains unresolved. Keep credentials and app contents out of this history.

</details>

### What if we can't finish?

| Situation | What the owner should see and what MODC should do |
| --- | --- |
| The main server restarts | Existing workloads keep running. Pause new coordinated changes until the server can recover its records and check outstanding jobs. |
| Oak stays offline | Show the last contact and the resources still held. Offer a guided review. Before starting a replacement elsewhere, establish that the old copy can't resume and write to the same data. |
| The owner cancels mid-copy | Stop scheduling further steps. Ask the provider what can still be stopped, then report any partial files and where the working copy lives. |
| A permission changes after approval | Check access again before the next step. Pause if the caller lost permission. Let an authorized owner review any cleanup. |
| The destination works but source cleanup fails | Report both copies and identify which one is active. Keep accounting for the old files. Offer cleanup separately. |

One database transaction can reserve space. It can't undo a disk copy on another computer. Each provider needs to specify where it can safely stop, what proves success and which cleanup requires another decision.

## Where planning fits

Once manual requests follow those rules, we can ask a broader question: **“Can I take Birch offline tonight?”**

A useful answer might look like this:

> **Birch still needs to stay on.** Photos can move to Oak, but its archive would remain on Birch. The backup VM also uses a USB drive attached to Birch. Move the archive and reconnect the drive before shutting down.

That's a good outcome even if nothing moves. An empty guest list would have missed the archive. For a maintenance request, show the blockers before starting any partial plan. Let the owner approve a smaller goal separately.

We could build that plan by hand or ask **SolverForge, running in a Docker container**, to work out a candidate. MODC chooses the scope of the problem it sends. That could cover new workloads, existing placements, maintenance windows or, eventually, how many instances of a service to run.

| MODC sends | SolverForge returns |
| --- | --- |
| A dated snapshot with a revision, relevant workloads, eligible computers, existing claims and dependencies | A proposed arrangement tied to that revision, with the changes needed to reach it |
| Rules that must hold, such as a required device or a computer that must stay available | Any unmet requirements or a report that it found no suitable plan within the time allowed |
| The owner's priorities, such as fewer interruptions or more spare memory | The expected improvement and the disruption it would cost, including the option to leave things alone |

Send only the facts needed for that problem. Use opaque IDs where names add nothing. The planner needs no host credentials, connector access, storage mounts or permission to launch jobs.

MODC checks every proposal against current permissions, capacity and provider restrictions. It also checks the order: if one move depends on another freeing space, verify the first release before starting the second. If two full computers would have to swap guests, the final arrangement may fit while neither move can start. Show that obstacle instead of offering an impossible plan.

The owner approves a specific set of changes. If a new plan changes the destination, downtime or data handling, ask again. If the planner is unavailable, manual work continues. The planner's API can wait until we know what information the manager can reliably supply.

## How small can we start?

I'd start with a module on the main server and one persistent store. A separate service would add another installation and recovery problem for someone running a single computer. Putting the checks in each workload manager would keep the code close to its runtime, but we'd still need one place to settle competing claims on the same disk.

The cost of centralizing this decision is availability. If the main server is down, coordinated changes wait. Making another server take over safely would require a separate design for transferring authority and rejecting work from the previous server.

| Step | What we'd learn before going further |
| --- | --- |
| **Observe first** | Compare the manager's read-only inventory with the existing machine and app pages. Identify missing readings, shared disks and workloads we can't reliably match. |
| **Create one VM on a chosen host** | Prove we can reserve space, survive a lost reply and recover after a restart on both local and joined computers. Keep the existing destination picker. |
| **Bring a second workload into the same check** | Race a system container and a VM for the last space on one disk. Extend coverage to apps, starts, resizes, restores, moves and scheduled work. Track which paths still bypass accounting. |
| **Review a maintenance plan** | Let an owner assemble dependent changes by hand, inspect downtime and recover from a partially completed move. |
| **Try an optional planner** | Compare its suggestions with the manual plan on the same snapshot. Check that unplugging it doesn't break any manual operation. |

Until every competing path participates, label the coverage honestly. A VM-only check can't guarantee space against an app install. During rollout, stop admitting new work and settle outstanding jobs before disabling the manager. Falling back to an older path while it still holds reservations would lose the protection.

<details>
<summary>What I'd want to demonstrate on disposable machines</summary>

| Try this | Evidence to look for |
| --- | --- |
| Submit two requests that each fit alone but can't fit together. | Only one reaches the host. The other explains which resource ran out. |
| Drop the reply after creation, then restart both ends. | One VM, one operation history and no lingering reservation after verification. |
| Delay the first command until after cancellation. | The host refuses the stale command, or MODC keeps the job unresolved until it can prove the command can't run. |
| Interrupt a copy and fill the remaining disk outside MODC. | The source survives. The owner can identify the partial copy and see why the move paused. |
| Revoke access or change a device after preview. | The affected step doesn't start. The explanation respects the viewer's current permissions. |
| Return a stale plan, then stop the planner. | MODC declines the stale changes. The owner can still create a workload manually. |

</details>

## Questions for review

1. **Where should the common check live?** Is there a path that needs to make a new resource commitment while the main server is unreachable? I'd like to hear the concrete case before we design an exception.
2. **What should we promise owners?** If a VM is off, should we keep enough memory for it to start? Should that depend on whether it starts at boot?
3. **When should MODC intervene?** I'd begin by reporting unexpected changes and asking the owner. Are there cases where waiting for approval would itself put data at risk?
4. **Which first test would you trust?** My vote is to pull the network cable after a joined computer creates a VM, restart the main server, then open the machine page from a phone. What would you need to see there before you'd trust the next move?

If we agree on the shared decision point, we can review the first create operation on its own. Choosing an optimizer, enabling automatic moves and adding server failover can each be separate decisions.