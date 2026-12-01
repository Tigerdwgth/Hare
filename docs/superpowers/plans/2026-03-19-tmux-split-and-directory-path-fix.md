# Directory Path Resolution Fix

## Diagnose and centralize default directory resolution

**Files:**
- Modify: `lib/ws-client.js`
- Modify: `packages/server/relay.js`
- Modify: `packages/server/frontend/src/FileBrowser.jsx`
- Modify: `packages/server/frontend/src/Dashboard.jsx`
- Test: `tests/*.test.js`
- Test: `packages/server/tests/relay.test.js`

- [ ] **Step 1: Write a failing test for machine directory defaults**
Cover a helper that resolves the effective default directory/home per machine and distinguishes root (`/root`) from non-root users (`/home/<user>` or actual home path).

- [ ] **Step 2: Run the targeted test and confirm RED**
Run: `node --test tests/*.test.js`
Expected: FAIL because there is no shared resolver yet.

- [ ] **Step 3: Add machine metadata reporting in `ws-client.js`**
Expose machine-side user/home/default-project information derived from actual runtime environment (`os.homedir()`, `process.env.USER` or equivalent, current project context if available).

- [ ] **Step 4: Forward the metadata through relay**
Include the machine directory metadata in the browser-visible machine/session state without breaking existing consumers.

- [ ] **Step 5: Refactor FileBrowser defaults to use machine-reported values**
Initialize `manualPath`, `treeRoot`, and `treeRootInput` from the selected machine’s resolved default directory instead of only recent history or empty string.

- [ ] **Step 6: Reuse the resolver for terminal launch paths**
Ensure `launchInDir`, and any fallback `cwd` logic use the same resolver and never hardcode `/root` or `/home/<fixed-user>`.

- [ ] **Step 7: Add root/non-root coverage**
Keep at least two cases in automated tests: one where the actual home is `/root`, another where the actual home is a non-root directory.

- [ ] **Step 8: Re-run targeted verification**
Run:
`node --test tests/*.test.js`
`cd packages/server && npm test`
Expected: PASS.
