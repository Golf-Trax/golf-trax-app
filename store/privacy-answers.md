# Store questionnaires: answers and evidence

Copy these into App Store Connect and Play Console. They describe the **store
apps**, not the website, which also runs Google Analytics. If the code changes,
change these, `src/features/legal/PrivacyPage.tsx` and the forms together.

Apple's wording was checked on its site in January 2027. Google's help pages
could not be opened from the build environment, so if a Play Console question is
worded differently, answer from the evidence column.

## What leaves the phone

| What | When | Where it goes | Kept | Evidence |
| --- | --- | --- | --- | --- |
| Email address, account ID | Only if the person signs in | Auth0; the ID also in Azure Cosmos DB | Until the account is deleted; then the ID and deletion time for 31 days after the deletion is complete. If a step fails, the ID is kept until it is finished. Auth0's logs may last longer (length to look up) | `src/auth/passwordlessClient.ts`, `api/src/auth.js`, `api/src/account-delete.js`, `api/src/account-finish.js` |
| Finished rounds: course, tees, date, scores, putts, fairways, notes | Only if signed in | Azure Cosmos DB | Until deleted; a deleted round for 90 days | `api/src/validate.js`, `src/sync/syncClient.ts`, `api/src/sync-core.js` |
| Issue time of the sign-in token (`tokenIat`), with each synced round and the profile | Only if signed in | Azure Cosmos DB | As long as the round or profile | `api/src/functions/sync.js`, `api/src/functions/profile.js` |
| Share card: course, place, tees, date, scores, stats | When "Share" is opened on a finished round | Azure Cosmos DB, public by link | Until taken down; no account attached. Account deletion takes down only links made on that device. Cached pictures can last a year or more | `src/domain/shareCard.ts`, `api/src/share-store.js`, `src/sync/shareRevocation.ts`, `api/src/functions/share-image.js` |
| Hashed network address | When a share link is made | Azure Cosmos DB | 2 hours | `consumeRateLimit` in `api/src/share-store.js` |
| Course search words | When searching | Our server, then GolfCourseAPI | Not stored by our code; GolfCourseAPI's practice unknown | `api/src/functions/search.js`, `api/src/shared.js` |

## What does not

| What | Evidence |
| --- | --- |
| Location. Read on a tap, used for sorting, held in memory only | `src/features/course-search/useGeolocation.ts` is the only reader; its result goes only to `src/domain/geo.ts` |
| Analytics. None in the store apps | `vite.config.ts` empties `VITE_GA_MEASUREMENT_ID` for the native build, so `src/analytics/config.ts` returns null and `gtag.js` never loads |
| Rounds in progress | Only completed rounds sync (`docs/PHASE2.md` §11) |
| Watch messages. Never sent to our server | `src/watch/`. Apple or Google carries them; Google may relay them, end-to-end encrypted |
| Exported backup file. Goes only to the app the person picks in the share sheet | `src/native/share.ts`; the copy in the app's cache is deleted at the next launch or export |
| Ads, advertising ID, purchases, contacts, photos, health data | No such SDK, permission or code |

## Apple: App Privacy

**Do you or your partners collect data from this app?** Yes.
**Is any of it used for tracking?** No.

| Data type | Purpose | Linked to the person? | Why |
| --- | --- | --- | --- |
| Contact Info → Email Address | App Functionality | Yes | Sign-in |
| Identifiers → User ID | App Functionality | Yes | Rounds are filed under it |
| User Content → Other User Content | App Functionality | Yes | Synced rounds and notes, with the sign-in token time stored beside them |
| Search History | App Functionality | No | Cautious: see below |
| Other Data | App Functionality | No | Hashed network address, 2 hours, to limit share-link abuse |

Everything else: **not collected**, including Location, Usage Data, Diagnostics
and Health & Fitness. Scores are typed in, not measured by a sensor.

`ios/App/App/PrivacyInfo.xcprivacy` must list the same five, with Search History
and Other Data unlinked.

The same file declares one "required reason" API: file timestamps, reason C617.1
(files inside the app's own folders), because of `@capacitor/filesystem`. That is
a declaration in the app, not a question on the form, and collects nothing.

**Search History** can be dropped only once the owner has confirmed both that
GolfCourseAPI does not keep searches and that Application Insights is off for the
Static Web App (it can log request addresses, which contain the search words).

## Apple: age rating

Answer **No** or **None** to every question. Expected result: **4+**.

| Question that may cause doubt | Answer | Why |
| --- | --- | --- |
| User-Generated Content | No | Apple means content *broadly distributed* in the app. GolfTrax has no feed, profiles or browsing; a share link opens in a browser for whoever was sent it |
| Messaging and Chat, Social Media | No | Neither exists |
| Shared Location | No | Location never leaves the phone |
| Unrestricted Web Access | No | The app contains no browser |
| Advertising | No | No ads |
| Contests, Gambling | No | Scores are only recorded. No stakes, prizes or leaderboards |
| Health or Wellness Topics | No | No health content |
| Parental Controls, Age Assurance | No | Neither exists |

## Google Play: Data safety

- **Does your app collect or share any of the required user data types?** Yes.
- **Is all of it encrypted in transit?** Yes. `API_ORIGIN` in `src/native/http.ts` and Auth0 are HTTPS.
- **Do you let users create an account?** Yes, by email with a one-time code.
- **Account deletion URL:** `https://golftrax.app/delete-account`
- **Can people delete some data without deleting the account?** Yes, any round in the app. If it asks for a URL, use the same one.
- **Independent security review?** No.

| Data type | Collected | Shared | Optional? | Purpose |
| --- | --- | --- | --- | --- |
| Personal info → Email address | Yes | No | Optional | Account management |
| Personal info → User IDs | Yes | No | Optional | Account management, App functionality |
| App activity → Other user-generated content | Yes | No | Optional | App functionality |
| App activity → In-app search history | Yes | No | Optional | App functionality |
| Device or other IDs | Yes | No | Optional | Fraud prevention, security |

- None is "processed ephemerally": each may be stored.
- Azure and Auth0 process data for us, which Google does not count as sharing. A share link and a course search are sent because the person asked for it. **Read Google's definition of "shared" on the form before confirming the search row**, since GolfCourseAPI is an outside service.
- *Device or other IDs* is the hashed network address. It is the cautious answer.
- **Location: not collected.** The app holds the approximate-location permission, but the position is not sent. The form is about data that leaves the phone.

## Google Play: content rating and other declarations

| Form | Answer |
| --- | --- |
| Content rating category | Utility, productivity, communication or other (not a game) |
| Violence, sex, language, drugs, gambling | No to all |
| Can users interact or exchange content in the app? | No |
| Does it share the user's location with others? | No |
| Digital purchases | No |
| Target age | 13–15, 16–17 and 18+. Choosing under 13 brings in the Families policy |
| Ads | No |
| Advertising ID | No. Check that the merged release manifest has no `AD_ID` permission |
| App access | Some functionality is restricted: optional sync. Use the instructions in `apple/review_notes.txt` |
| Health apps | No health features |
| Financial features, News, Government | No |

## Apple: export compliance

The apps use only HTTPS and the encryption built into the operating system, so
the answer is "exempt". The iPhone app's Info.plist already says so
(`ITSAppUsesNonExemptEncryption` is `false`), so App Store Connect won't ask.
