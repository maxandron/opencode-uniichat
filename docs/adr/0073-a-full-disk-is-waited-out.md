# 0073: A full disk is waited out

On Dec 28 the disk filled up. Three sessions failed their turn with `UniiChat saveViews failed ...: ENOSPC`. The store was fine: the loader skips torn lines, and it removes leftover temp files on the next save. Even so, each failed turn had to be sent again by hand.

Now each write the chat makes while it runs (log records, tree nodes, agent logs, the views, `system.txt`, attachments) retries when it fails with `ENOSPC` or `EDQUOT`. The retries start 1 s apart, double up to 30 s, and stop after 10 minutes (`DISK_WAIT` in `store.ts`). The first failure logs one warning that asks the user to free space. A turn that writes waits along with it, and it goes on once space is back. If the disk is still full after 10 minutes, the write fails as before. Any other error fails at once.

Every one of these writes is safe to repeat. An append that was cut off leaves a torn line, and the next append starts on a fresh line. Snapshot and atomic temp files are removed before they are written again. An attachment cut short is now deleted, so it cannot later count as saved. Undo, repair and fork writes keep failing at once: they run while the user is waiting at the keyboard, and they can be run again.
