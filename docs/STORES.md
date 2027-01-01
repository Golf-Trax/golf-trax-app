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

Cost: nothing. Wait: none.

1. Put the publisher's legal name and a public contact email in `src/features/legal/publisher.ts`. Use a shared address such as `support@`, not a personal one. Someone must read it: people who can't sign in will write there to have accounts deleted, and others to have shared pages removed.
2. Make the checks in the table below, then run `node store/check.mjs`. It fails until the name, the email and the provider confirmation are filled in.
3. In Auth0, create the **Native** application for the store apps, with emailed codes turned on, and save its client ID on GitHub as the repository **variable** `VITE_AUTH0_NATIVE_CLIENT_ID` (Settings → Secrets and variables → Actions → Variables). Without it the apps work but have no sign-in.
4. Turn on account deletion on the server: "Account deletion settings" in [`PHASE2-SETUP.md`](PHASE2-SETUP.md). Until then, the delete button says it isn't available, and **both stores can reject that**.
5. Deploy the website, then open `https://golftrax.app/privacy` and `https://golftrax.app/delete-account` directly. Delete a test account from the second.

**Only the owner can check these.** The code can't show them:

| Owner must | Where | Why |
| --- | --- | --- |
| Confirm that the terms with **Microsoft, Auth0 (Okta), Google and GolfCourseAPI** each require the same or equal protection as our policy | Each provider's data protection terms. We have seen no agreement with GolfCourseAPI; ask them | Apple requires the policy to say so (guideline 5.1.1(i)). Once all four are confirmed, set `providerTermsConfirmed: true` in `src/features/legal/publisher.ts`; until then the page leaves the sentence out. If one doesn't, ask a lawyer or stop using it |
| Look up how long **Auth0** keeps sign-in logs | Auth0 dashboard, under the plan's log retention | The page says "a limited time". Length: **owner must look up** |
| Look up how long **Cosmos DB** keeps backups | Azure portal → the Cosmos DB account → Backup & Restore | The page says "a limited time". Length: **owner must look up** |

Once you know the two lengths, put them in `src/features/legal/PrivacyPage.tsx`.

## 5. Let the build service sign the Apple apps

Cost: nothing. Wait: none.

App Store Connect → Users and Access → Integrations → App Store Connect API →
**Team Keys** → create one with the **Admin** role, which cloud signing needs. The
file can be downloaded **once**. It can manage your whole Apple account, so store
it only as a secret in the build service, never in the project or an email.

## 6. Create the app in App Store Connect

Cost: nothing. Wait: none.

1. Accept the agreements under Business. The free-app agreement is enough if GolfTrax is free.
2. New app → iOS → bundle ID `app.golftrax`. The name is reserved from this moment, so you will learn here if it's taken.
3. Paste the texts from `store/apple/en-US/`. Category: Sports.
4. Privacy policy URL: `https://golftrax.app/privacy`. Support URL: a page showing your contact email. The privacy page does once step 4 is done; a proper support page is better.
5. Fill in App Privacy and the age rating from [`store/privacy-answers.md`](../store/privacy-answers.md).
6. **EU trader declaration** (Business → Compliance). Apple requires an answer even if you don't sell in the EU. A company publishing an app professionally is usually a trader, but it's your call to make. For a trader, Apple shows your address, phone number and email on EU store pages, and asks for documents to verify them.
7. Choose the price and countries.

## 7. Add the Apple screenshots

Cost: nothing. Wait: none. Use real screens from the finished apps.

- **iPhone:** 1320 × 2868, 1290 × 2796 or 1260 × 2736. Up to 10; three to five is plenty. App Store Connect tells you if it wants another size.
- **Apple Watch:** at least one, for example 416 × 496. Use the same size throughout.
- **iPad:** not needed. GolfTrax is built for iPhone only.

## 8. Test, then submit to Apple

Cost: nothing. Wait: Apple says 90% of submissions are reviewed within 48 hours. Allow for one rejection and resubmission.

1. Install through **TestFlight** on a real iPhone and Apple Watch. Play a round.
2. Set up the review mailbox ([`store/README.md`](../store/README.md)).
3. Paste `store/apple/review_notes.txt`, with the mailbox's web address in the last line, and put its sign-in details in Sign-In Information.
4. Choose to release manually, so that you pick the day.

## 9. Create the app in Play Console

Cost: nothing. Wait: none.

1. Create app → GolfTrax → App → Free. A free app can't be made paid later.
2. Paste the texts from `store/google/en-US/`. Category: Sports.
3. Add a 512 × 512 icon, a 1024 × 500 feature graphic and at least two phone screenshots.
4. Under App content, fill in every form from [`store/privacy-answers.md`](../store/privacy-answers.md). In **Data safety**, the account deletion URL is `https://golftrax.app/delete-account`.
5. Accept Play App Signing.

## 10. Upload the first Android version by hand

Cost: nothing. Wait: minutes.

**Once, before the first build:**

1. Make an upload key. `keytool` comes with Java, and asks you to choose a password:

   ```bash
   keytool -genkeypair -keystore upload.keystore -storetype PKCS12 \
     -alias upload -keyalg RSA -keysize 4096 -validity 10000
   ```

2. Keep `upload.keystore` and its password somewhere safe, and never in the project. Google can replace a lost upload key, but it takes a request and a wait.
3. On GitHub, open Settings → Secrets and variables → Actions, and add:

| Name | Kind | Value |
| --- | --- | --- |
| `ANDROID_UPLOAD_KEYSTORE_BASE64` | Secret | The output of `base64 < upload.keystore` |
| `ANDROID_UPLOAD_KEYSTORE_PASSWORD` | Secret | The password you chose. The key and the file must share it, as they do with the command above |
| `ANDROID_UPLOAD_KEY_ALIAS` | Secret | `upload` |
| `VITE_AUTH0_NATIVE_CLIENT_ID` | Variable | The client ID from step 4. It is public. Without it the apps have no sign-in |
| `VITE_API_ORIGIN` | Variable | Leave it out. Only needed if the server moves from `https://golftrax.app` |

**For every version:**

1. On GitHub, open Actions → **Android release** → Run workflow. Enter a version number higher than the last one you uploaded: 1 the first time. The workflow must be on the `main` branch for the button to show.
2. It stops with a message if the publisher details or the signing secrets are missing. Otherwise, download `google-play-bundles` from the finished run. It holds one file for the phone and one for the watch, signed with the same key. Nothing is sent to Google.
3. Upload the phone file yourself under Internal testing, and install it on a real phone.

Google's upload service can't create an app's first release, so the first one must
be uploaded by hand. Later ones could be automated.

## 11. Add the Wear OS app

Cost: nothing. Wait: a separate review, a few days*.

1. Test and release → Advanced settings → **Form factors** → Add → **Wear OS**. Agree to its review policy.
2. Add at least one square watch screenshot, showing only the app: no watch frame and no added text.
3. Upload the watch file from step 10 to the **Wear OS track**, which is separate from the phone's. It has the same package name and signing key, and its own version number.

If the watch app is refused, it can hold up later changes to the listing until it
is fixed.

## 12. Test and publish on Google Play

Cost: nothing. Wait: a few days* for a first review. **Personal accounts: at least 14 more days** for the 12-person test, then a request for access.

1. Run a closed test.
2. Promote the phone and watch releases to production, and start with a small share of users.

## Afterwards

- Renew Apple each year. If it lapses, the app leaves the store.
- Change the review mailbox password after each review.
- When the app starts collecting, sending or keeping anything new, update the privacy page, `store/privacy-answers.md` and both stores' forms **before** releasing it.

## Worth a lawyer's hour

The privacy page describes what the code does. It isn't legal advice. Ask about:

- **Europe.** The website starts Google Analytics, which sets cookies, without asking first. European rules generally require consent. The store apps are not affected.
- Whether the providers' standard terms are enough, including for the "same or equal protection" statement in step 4.
- Whether GolfCourseAPI's terms allow its course data in apps sold or given away in the stores. Apple asks you to confirm you have the rights.
