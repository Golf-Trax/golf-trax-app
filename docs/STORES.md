# Publishing GolfTrax: what to do, in order

For the person who owns the accounts. Texts and answers to paste are in
[`store/`](../store/README.md). Waiting times marked * are estimates.

**Cost:** $99 a year to Apple, $25 once to Google. A D-U-N-S number is free.

**Time:** plan on about 3 to 5 weeks*, nearly all of it waiting for checks. Start
steps 1 to 3 first, as everything else waits for them.

## 1. Decide who the publisher is

Cost: nothing, if the company exists. Wait: none.

The publisher's name is shown publicly in both stores. Choose one and use exactly
the same name everywhere.

- **An organization (recommended).** It must be a registered legal entity such as an LLC; a trading name isn't enough. It needs a D-U-N-S number, a working website on its own domain, and an email address on that domain.
- **You personally.** Quicker to open, but your own name is shown in both stores. Google also makes new personal accounts run a test with **12 people opted in for 14 days in a row** before publishing.

Also check the name. The App Store already has **GolfTrak** (by Golftrak, Inc.)
and there is a golf app called **GolfTraxx**. Search both stores and the US
trademark register, and ask a lawyer if it matters to you, before paying for
anything tied to the name.

## 2. Get the D-U-N-S number (organizations only)

Cost: free. Wait: up to 5 business days, then up to 2 more before Apple sees it.

Look the company up through Apple's D-U-N-S page first: it may already have one.
The name and address must match the company's registration exactly.

## 3. Open the two developer accounts

**Apple Developer Program**, as an Organization. Cost: $99 a year. Wait: a few days to two weeks*.

1. Use an Apple Account with two-factor sign-in on, and your real name.
2. You must have the authority to sign contracts for the company.

**Google Play Console**, as an Organization. Cost: $25 once. Wait: a few days to two weeks*.

1. Have company documents and your ID ready for verification.
2. The developer contact details you enter are shown publicly.

## 4. Give the project what it's missing

Cost: nothing. Wait: none. Everything here can be done in a browser.

1. **Bring this work into `main`** by merging its pull request on GitHub. The release buttons show only for work that is on `main`. Merging also publishes the website.
2. **Fill in the publisher.** On GitHub, open [`src/features/legal/publisher.ts`](../src/features/legal/publisher.ts), press the pencil, and replace each `null`:
   - `legalName`: the name from step 1, in quotes.
   - `contactEmail`: a shared address such as `support@`, in quotes, not a personal one. It is public. Someone must read it: people will write there for help, to have accounts deleted and to have shared pages removed.
   - `providerTermsConfirmed`: `true`, without quotes, but only after the first check in the table below.

   Press **Commit changes**. Both release builds stop until all three are filled in.
3. **Set up sign-in for the apps.** In the [Auth0 dashboard](https://manage.auth0.com) (menu names may differ slightly):
   1. Applications → Applications → **Create Application** → **Native**. Name it `GolfTrax apps`.
   2. Its Settings → Advanced Settings → **Grant Types**: turn on **Passwordless OTP** and **Refresh Token**. Save.
   3. In the same Settings, turn on **Refresh Token Rotation**. Save.
   4. Authentication → **Passwordless** → Email → Applications: turn it on for `GolfTrax apps`.
   5. Applications → APIs → the GolfTrax API → Settings: turn on **Allow Offline Access**.
   6. Copy the new application's **Client ID**. On GitHub, open Settings → Secrets and variables → Actions → **Variables** → New repository variable. Name: `VITE_AUTH0_NATIVE_CLIENT_ID`. It is not secret. Without it the apps work but have no sign-in.
4. **Turn on account deletion** on the server: "Account deletion settings" in [`PHASE2-SETUP.md`](PHASE2-SETUP.md). Until then, the delete button says it isn't available, and **both stores can reject that**.
5. **Check the public pages** once the website has updated. Open each address directly and look for the contact email: `https://golftrax.app/support`, `https://golftrax.app/privacy` and `https://golftrax.app/delete-account`. Delete a test account from the last one.

**Only the owner can check these.** The code can't show them:

| Owner must | Where | Why |
| --- | --- | --- |
| Confirm that the terms with **Microsoft, Auth0 (Okta), Google and GolfCourseAPI** each require the same or equal protection as our policy | Each provider's data protection terms. We have seen no agreement with GolfCourseAPI; ask them | Apple requires the policy to say so (guideline 5.1.1(i)). Once all four are confirmed, set `providerTermsConfirmed: true` in `src/features/legal/publisher.ts`; until then the page leaves the sentence out. If one doesn't, ask a lawyer or stop using it |
| Look up how long **Auth0** keeps sign-in logs | Auth0 dashboard, under the plan's log retention | The page says "a limited time". Length: **owner must look up** |
| Look up how long **Cosmos DB** keeps backups | Azure portal → the Cosmos DB account → Backup & Restore | The page says "a limited time". Length: **owner must look up** |

Once you know the two lengths, put them in `src/features/legal/PrivacyPage.tsx`.

## 5. Let GitHub sign the Apple app

Cost: nothing. Wait: Apple reviews the request for API access; it gives no time.

You don't need a Mac or a certificate. Apple keeps the signing certificate and
makes it the first time GitHub asks.

1. **Register the app's ID.** [developer.apple.com/account](https://developer.apple.com/account) → Certificates, Identifiers & Profiles → Identifiers → **+** → App IDs → App. Description: `GolfTrax`. Bundle ID: **Explicit**, `app.golftrax`. Tick no capabilities. Continue → **Register**. The watch app's two IDs, `app.golftrax.watchkitapp` and `app.golftrax.watchkitapp.widget`, should be registered by the first build. If it says one is missing, add it the same way.
2. **Ask for API access.** [App Store Connect](https://appstoreconnect.apple.com) → Users and Access → **Integrations** → Request Access → agree → Submit. Only the account holder can. Skip this if you see Team Keys already.
3. **Make the key.** On the same page: **Team Keys** → Generate API Key. Name: `GitHub`. Access: **Admin**, as lesser roles can't use Apple's certificate. Press Generate.
4. **Download it.** You can do this **once**. The file is called `AuthKey_` and some letters, `.p8`. It can manage your whole Apple account, so never put it in the project or an email. Keep one copy in a password manager.
5. **Turn the file into text**, which you will paste in the next step:
   - Mac or Linux: open Terminal and run `base64 < ` followed by the file's path.
   - Windows: open PowerShell and run `[Convert]::ToBase64String([IO.File]::ReadAllBytes("` + the file's full path + `"))`.
6. **Give GitHub four values.** On GitHub, open Settings → Secrets and variables → Actions. Use New repository **secret** for the first three, and the Variables tab for the last.

| Name | Kind | Value | Where to find it |
| --- | --- | --- | --- |
| `APP_STORE_CONNECT_ISSUER_ID` | Secret | Issuer ID | Above the list of Team Keys |
| `APP_STORE_CONNECT_KEY_ID` | Secret | Key ID | Beside the key in that list |
| `APP_STORE_CONNECT_KEY_P8_BASE64` | Secret | The text from item 5 | The downloaded file |
| `APPLE_TEAM_ID` | Variable | 10 letters and digits | [developer.apple.com/account](https://developer.apple.com/account) → Membership details |

If the key ever leaks, revoke it on the Team Keys page and make another.

## 6. Create the app in App Store Connect

Cost: nothing. Wait: none.

1. Under **Business**, accept the agreements. The free-app agreement is enough if GolfTrax is free.
2. **Apps** → **+** → New App. Platform: **iOS**, which includes the watch. Name: from `name.txt`. Language: English (U.S.). Bundle ID: `app.golftrax`. SKU: `golftrax`. Access: Full. Press Create. You will learn here if the name is taken.
3. On the version page, set **Version** to the one in [`package.json`](../package.json), `0.1.0` today. It must match the build. To launch as 1.0.0, change `package.json` on GitHub first; both stores then use it.
4. Paste the texts from [`store/apple/en-US/`](../store/apple/en-US/). Each file is named after its box. Leave out `release_notes.txt`, which is for the second version.
5. **Support URL:** the address in `support_url.txt`. Apple requires that page to show real contact details, so finish step 4 first.
6. App Information → Category: Sports.
7. **App Privacy:** privacy policy URL from `privacy_url.txt`, and answers from [`store/privacy-answers.md`](../store/privacy-answers.md). The age rating answers are there too.
8. **EU trader declaration** (Business → Compliance). Apple requires an answer even if you don't sell in the EU. A company publishing an app professionally is usually a trader, but it's your call to make. For a trader, Apple shows your address, phone number and email on EU store pages, and asks for documents to verify them.
9. Choose the price and countries.

## 7. Build the Apple app and try it

Cost: nothing. Wait: the build should take under an hour*, then Apple processes it, often in under an hour*.

**This build has never run with a real Apple account. Expect to fix something the
first time.**

1. On GitHub: **Actions** → **iOS release** → **Run workflow** → choose `main` → Run workflow. There is nothing to type. The build number is the run's number.
2. If a setting is missing, it stops with a message naming it. If Apple refuses, its reason is in the red step:
   - *Cloud signing permission error*: the key's role isn't Admin. Make a new key, as a role can't be changed.
   - *No suitable application records were found*: step 6, item 2 isn't done.
   - *An agreement is missing or has expired*: accept it under Business, or at developer.apple.com/account.
   - *Not authorized* or *401*: the issuer ID, key ID or key text doesn't match, or the key was revoked.
   - *Bundle version already used*: start a new run. Re-running an old one repeats its number.
3. In App Store Connect, open GolfTrax → **TestFlight**. When the build has finished processing, press **+** beside Internal Testing, name the group, and turn on **Enable automatic distribution**. Then Invite Testers → yourself.
4. Install **TestFlight** from the App Store on your iPhone, accept the emailed invitation and install GolfTrax. Then install it on the watch: Watch app on the iPhone → GolfTrax → Install.
5. Play a round with both. Sign in, and delete a test account.

## 8. Add screenshots and submit to Apple

Cost: nothing. Wait: Apple says 90% of submissions are reviewed within 48 hours. Allow for one rejection and resubmission.

1. **Take the screenshots** on your own iPhone and watch, or ask for them to be made. They must be real screens from the app.
   - **iPhone:** at least one at 1206 × 2622 or 1179 × 2556 (the 6.1 to 6.3-inch phones), and one large: 1320 × 2868, 1290 × 2796 or 1260 × 2736. Three to five is plenty; the limit is 10.
   - **Apple Watch:** at least one, for example 416 × 496. Use the same size throughout. To take them, first turn on Enable Screenshots in the watch's Settings → General. Sample watch screens are also in the **iOS** run on GitHub, under `ios-screenshots`.
   - **iPad:** not needed. GolfTrax is built for iPhone only.
2. Set up the review mailbox ([`store/README.md`](../store/README.md)). Under App Review Information, tick Sign-in required and enter its address and password.
3. Paste [`store/apple/review_notes.txt`](../store/apple/review_notes.txt) into Notes, with the mailbox's web address in the last line. Add your name, phone number and email for the reviewer.
4. Under **Build**, press **+** and choose the build you tested. The encryption question is already answered inside the app.
5. Choose to release manually, so that you pick the day.
6. Press **Add for Review**, then **Submit**. Once it's approved, press **Release This Version**.

## 9. Create the app in Play Console

Google's help pages couldn't be opened while writing steps 9 to 12, so some button
names may differ.

Cost: nothing. Wait: none.

1. Create app → GolfTrax → App → Free. A free app can't be made paid later.
2. Paste the texts from `store/google/en-US/`. Category: Sports.
3. Add `icon.png` and `feature-graphic.png` from `store/google/en-US/images/`, and at least two phone screenshots. Under Store settings → contact details, enter the public contact email and `https://golftrax.app/support`.
4. Under App content, fill in every form from [`store/privacy-answers.md`](../store/privacy-answers.md). In **Data safety**, the account deletion URL is `https://golftrax.app/delete-account`.
5. Accept Play App Signing.

## 10. Upload the first Android version by hand

Cost: nothing. Wait: minutes.

**Once, before the first build:**

1. Make an upload key. Install Java 21 from [adoptium.net](https://adoptium.net) if you don't have it, then run this in Terminal or PowerShell, on one line in PowerShell without the `\`. It asks you to choose a password:

   ```bash
   keytool -genkeypair -keystore upload.keystore -storetype PKCS12 \
     -alias upload -keyalg RSA -keysize 4096 -validity 10000
   ```

2. Keep `upload.keystore` and its password somewhere safe, and never in the project. Google can replace a lost upload key, but it takes a request and a wait.
3. On GitHub, open Settings → Secrets and variables → Actions, and add these in the same way as in step 5:

| Name | Kind | Value |
| --- | --- | --- |
| `ANDROID_UPLOAD_KEYSTORE_BASE64` | Secret | `upload.keystore` turned into text, as in step 5, item 5 |
| `ANDROID_UPLOAD_KEYSTORE_PASSWORD` | Secret | The password you chose. The key and the file must share it, as they do with the command above |
| `ANDROID_UPLOAD_KEY_ALIAS` | Secret | `upload` |
| `VITE_AUTH0_NATIVE_CLIENT_ID` | Variable | Already added in step 4 |
| `VITE_API_ORIGIN` | Variable | Leave it out. Only needed if the server moves from `https://golftrax.app` |

**For every version:**

1. On GitHub, open Actions → **Android release** → **Run workflow** → choose `main`. Enter a version number higher than the last one you uploaded: 1 the first time. Press Run workflow.
2. It stops with a message if the publisher details or the signing secrets are missing. Otherwise, open the finished run and download `google-play-bundles` from its Artifacts. Unzip it. It holds one file for the phone and one for the watch, signed with the same key. Nothing is sent to Google.
3. In Play Console, open GolfTrax → Test and release → Testing → **Internal testing** → **Create new release**. Upload the `golftrax-phone` file, paste the notes from `changelogs/default.txt`, then Next → **Save and publish**.
4. On the **Testers** tab, make an email list with your own address. Open the link it gives you on a real phone and install GolfTrax.

Google's upload service can't create an app's first release, so the first one must
be uploaded by hand. Later ones could be automated.

## 11. Add the Wear OS app

Cost: nothing. Wait: a separate review, a few days*.

1. Test and release → Advanced settings → **Form factors** → Add → **Wear OS**. Agree to its review policy.
2. Add at least one square watch screenshot, showing only the app: no watch frame and no added text.
3. On the Internal testing page, use the form-factor menu to switch to **Wear OS only**. Create a release there with the `golftrax-watch` file from step 10. This track is separate from the phone's. The file has the same package name and signing key, and its own version number.

If the watch app is refused, it can hold up later changes to the listing until it
is fixed.

## 12. Test and publish on Google Play

Cost: nothing. Wait: a few days* for a first review. **Personal accounts: at least 14 more days** for the 12-person test, then a request for access.

1. On the Dashboard, finish everything still listed under setting up the app.
2. Play a round on a real phone and watch from the internal test.
3. **Personal accounts only:** Testing → Closed testing → create a release, invite at least 12 people, wait 14 days, then press **Apply for production** on the Dashboard.
4. Production → choose the countries → **Create new release** → **Add from library** and pick the phone file → Next → send it for review. Do the same for Wear OS. For later updates, start with a small share of users.

## Afterwards

- Renew Apple each year. If it lapses, the app leaves the store.
- Change the review mailbox password after each review.
- When the app starts collecting, sending or keeping anything new, update the privacy page, `store/privacy-answers.md` and both stores' forms **before** releasing it.

## Worth a lawyer's hour

The privacy page describes what the code does. It isn't legal advice. Ask about:

- **Europe.** The website starts Google Analytics, which sets cookies, without asking first. European rules generally require consent. The store apps are not affected.
- Whether the providers' standard terms are enough, including for the "same or equal protection" statement in step 4.
- Whether GolfCourseAPI's terms allow its course data in apps sold or given away in the stores. Apple asks you to confirm you have the rights.
