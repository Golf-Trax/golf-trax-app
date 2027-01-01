# Store submission files

| File | Use |
| --- | --- |
| `apple/en-US/*.txt` | App Store listing, one file per field |
| `apple/review_notes.txt` | App Review notes. Add the mailbox address when submitting |
| `google/en-US/` | Google Play listing, release notes, icon and feature graphic |
| `render-images.mjs` | Redraws those two pictures if the icon changes |
| `privacy-answers.md` | Privacy, Data safety and rating answers, with the code behind each |
| `check.mjs` | `node store/check.mjs` before every store build |

The steps are in [`docs/STORES.md`](../docs/STORES.md). The file names follow
fastlane's, so they can be uploaded by it later. Limits are enforced by
`src/features/legal/storeListing.test.ts`.

Apple does not accept "What's New" for a first version: `release_notes.txt` is
for the second.

## Claims that must be true before submitting

The listings describe the finished apps. Delete any line that is not true in the
build being submitted.

| Claim | Depends on |
| --- | --- |
| Everything under "Score from your … watch" | The watch app being in that build and tested with a real phone |
| "Run out of battery, and your round picks up" | The dead-battery test passing on that build |
| "Sign in with your email", "on your other devices" | `VITE_AUTH0_NATIVE_CLIENT_ID` being set; without it the store apps have no sign-in |
| "Delete your account, and the rounds synced to it, in the app or on the web" | The deletion settings being on the server (`docs/PHASE2-SETUP.md`) |
| "No ads and no analytics in the app" | The native build keeping the analytics ID empty |

Don't add GPS distances, official handicaps, or a number of courses. The app
doesn't do the first two and we have no source for the third.

## Letting a reviewer sign in

Signing in needs a code sent by email, and a reviewer can't read our email. They
don't need an account for anything but sync, and the notes say so first. For sync:

1. Create one new mailbox used for nothing else, for example `review@` your domain. Its provider must offer webmail that opens with **just an address and password**.
2. Sign in to GolfTrax with it once and save a finished round.
3. Put its address and password in Apple's Sign-In Information and Google's App access. Put the webmail address in the notes.
4. Test it from a phone on mobile data, in a private window. If the provider asks for a second code or blocks a new location, choose another provider: reviewers will hit the same wall.
5. Change the password after approval, and set a new one for each review.

This changes nothing in the app or server. The worst a leaked password exposes is
a test account with one made-up round. **Don't** add a fixed code, a hidden bypass or a special
case for one address: it would be a permanent way in, on every install.

If no such mailbox can be found, attach a short screen recording of sign-in, sync
and deletion, and ask App Review what they need. Apple accepts a demo mode instead
of an account only with prior approval.
