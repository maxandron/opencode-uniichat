# 0072: Deadlines do not wait for cleanup

On Nov 16 a chat's compaction stopped for over an hour: 8 calls running, 31 waiting, 0 failed, and every turn waiting on them. The 4-minute call timeout never fired. Effect's `timeoutOrElse` returns only after the timed-out call's interruption ends, and that includes its finalizers; our call's finalizer deletes the throwaway session, and a delete that never ends held the timeout forever. The wait for an overlapping earlier call to start, and a turn's wait for summaries, had no limit at all.

Now:

- A call's timeout (`compaction.timeoutMs`) cuts the call loose (`cutLoose`): the node fails at once and is retried; the call is interrupted in the background.
- The wait for an overlapping call to start, kept only to share its cache, gives up after `compaction.timeoutMs`.
- The throwaway session is deleted in the background, bounded to 60 s; a failure is logged.
- A turn waits for summaries at most `compaction.turnWaitMs` (default 10 minutes), then goes on with the view as it stands: unbuilt lines show as not summarized yet, and the status error says so.

Which step hung on Nov 16 is not known; these bounds hold whichever it was. A cut-loose call may still finish later; its result is dropped, since the node's retry took its place.
