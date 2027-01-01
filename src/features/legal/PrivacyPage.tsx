/**
 * `/privacy`. Both stores and App Review compare this page with what the apps
 * do, so every statement describes code that exists. Anything that changes what
 * is stored, sent or kept has to change this page and store/privacy-answers.md.
 */
import { Link } from 'react-router-dom'
import { Email, LegalPage, LINK, List, P, Section } from './LegalPage'
import { publicFacts, PUBLISHER, type Publisher } from './publisher'

const UPDATED = 'January 1, 2027'

export function PrivacyPage({ publisher = PUBLISHER }: { publisher?: Publisher }) {
  const { legalName, contactEmail, providerTermsConfirmed } = publicFacts(publisher)

  return (
    <LegalPage title="Privacy policy">
      <p className="mt-1 text-sm text-slate-500">Last updated {UPDATED}</p>
      <P>
        This policy covers the GolfTrax website, the iPhone and Android apps, and the Apple Watch
        and Wear OS apps.
        {legalName && ` GolfTrax is published by ${legalName}.`}
      </P>

      <Section title="The short version">
        <List>
          <li>You can use GolfTrax without an account. Your rounds are stored on your device.</li>
          <li>
            If you sign in, we store your email address and your finished rounds so they appear on
            your other devices.
          </li>
          <li>GolfTrax has no ads, and we don’t sell your information.</li>
          <li>The website uses Google Analytics. The iPhone, Android and watch apps don’t.</li>
          <li>Your location is used on your device and isn’t sent to us.</li>
          <li>You can delete your account, and the rounds synced to it, at any time.</li>
        </List>
      </Section>

      <Section title="What stays on your device">
        <P>
          Rounds, scores, notes, courses you’ve looked up or typed in, and your settings are saved
          on your device. Without an account, we receive a round only if you share it. The website
          also counts some totals, described under “Website analytics”.
        </P>
        <P>
          In the iPhone and Android apps, your phone’s own backup to iCloud or Google may include
          a copy of your rounds. You control that in your phone’s settings. A backup file you export
          from GolfTrax goes only where you save or send it.
        </P>
      </Section>

      <Section title="Your account, if you choose to have one">
        <P>An account is only for keeping rounds in sync. If you sign in, we store:</P>
        <List>
          <li>your email address and an account ID;</li>
          <li>
            each finished round: the course, the tees you played (men’s or women’s), the date, your
            scores, putts and fairways, and any notes you wrote;
          </li>
          <li>when each round was last changed;</li>
          <li>
            with each round and your profile, when the sign-in that saved it was issued or renewed.
          </li>
        </List>
        <P>
          Rounds you haven’t finished aren’t uploaded. We use this information to sign you in, sync
          your rounds and keep deleted data from coming back, and for nothing else.
        </P>
        <P>
          Signing out removes the account’s rounds from that device, including any in progress.
          GolfTrax tries to sync finished rounds first, and warns you if any round would be lost.
        </P>
        <P>
          If someone else signs in on your device before you sign out, any of your rounds that
          haven’t synced stay on it, with your email address, so they aren’t lost. GolfTrax doesn’t
          show them to the other person, only how many there are. They appear again when you sign
          in.
        </P>
      </Section>

      <Section title="Course search">
        <P>
          When you search for a course, your search words go to our server, which passes them to
          GolfCourseAPI, the service that supplies the course details. We don’t send it your name,
          email address, account or network address.
        </P>
      </Section>

      <Section title="Location">
        <P>
          If you tap “Use my location”, GolfTrax asks your device where you are and sorts courses
          by distance. This happens on your device. GolfTrax doesn’t send your location to us or
          anyone else, and doesn’t save it. Your device or browser may use its own location service
          to work out where you are. GolfTrax never asks for your location in the background.
        </P>
      </Section>

      <Section title="Sharing a round">
        <P>
          When you open “Share” on a finished round, GolfTrax creates a public web page for it.
          Anyone with the link can see it. It shows the course and place, tees, date, scores and
          stats. It doesn’t include your name, email address or notes, and we don’t record whose it
          is.
        </P>
        <P>
          To stop misuse, we keep a scrambled form of the network address that created a link for
          about two hours.
        </P>
        <P>
          Shared pages stay up until they’re taken down. Deleting a round doesn’t take down its
          page. Deleting your account takes down the links made on the device you delete it from,
          once the deletion is confirmed. If a link can’t be taken down then, GolfTrax tries again
          each time it’s opened or comes back online on that device. If the app is removed or its
          storage is cleared first, it can’t take that link down. Links made on other devices keep
          working.
          {contactEmail && ' You can also email us the link and ask us to remove it.'}
        </P>
        <P>
          Browsers and other apps may keep a copy of a card’s picture for a year or more, even after
          its link is taken down.
        </P>
      </Section>

      <Section title="Your watch">
        <P>
          Scores pass between your phone and your watch, and both keep a copy. We don’t
          receive them. They travel over Apple’s or Google’s own watch connection. On Wear OS, when
          the two are out of Bluetooth range, Google may relay them through its servers, encrypted
          so that Google can’t read them.
        </P>
      </Section>

      <Section title="Website analytics">
        <P>
          On the website, Google Analytics tells us which screens are used and how often rounds are
          started, finished and shared. It uses cookies. It receives your network address, details
          of your browser and device, and, for a finished round, the number of holes, total score
          and score against par. We don’t send it your email address, account, course names or
          round links. You can block it with{' '}
          <a className={LINK} href="https://tools.google.com/dlpage/gaoptout">
            Google’s opt-out add-on
          </a>{' '}
          or a content blocker, and GolfTrax will still work.
        </P>
        <P>The iPhone, Android and watch apps contain no analytics or advertising.</P>
      </Section>

      <Section title="Who handles information for us">
        <List>
          <li>
            <strong>Microsoft Azure</strong> runs our website, server and database in the United
            States. Like any web host, it handles network addresses and may keep them briefly in
            server logs.
          </li>
          <li>
            <strong>Auth0 (Okta)</strong> handles sign-in. It holds your email address and a record
            of sign-ins, and uses an email service to deliver your sign-in message.
          </li>
          <li>
            <strong>Google</strong> provides analytics on the website only.
          </li>
          <li>
            <strong>GolfCourseAPI</strong> receives course searches, as described above.
          </li>
        </List>
        {providerTermsConfirmed && (
          <P>
            Each of them must give your information the same or equal protection as this policy does.
          </P>
        )}
        <P>
          Apple and Google may also give us crash reports and download counts, if you’ve allowed
          that in your phone’s settings. These don’t tell us who you are.
        </P>
        <P>
          We may disclose information if the law requires it. We don’t share it for advertising.
        </P>
      </Section>

      <Section title="How long we keep it">
        <List>
          <li>Synced rounds and your account: until you delete them.</li>
          <li>
            A synced round you delete: hidden at once, and erased from our server 90 days later. The
            delay lets your other devices learn that it was deleted.
          </li>
          <li>
            After you delete your account: your account ID and the time of deletion, for 31 days
            after the deletion is complete. This is only so that another of your devices can’t
            upload the old rounds again. If a step fails, we keep the ID until the deletion is
            finished.
          </li>
          <li>
            Auth0’s sign-in logs and our database’s automatic backups: these may keep data for a
            limited time after it’s deleted.
          </li>
        </List>
      </Section>

      <Section title="Your choices">
        <List>
          <li>
            <Link className={LINK} to="/delete-account">
              Delete your account
            </Link>{' '}
            in the app’s Settings or on the web.
          </li>
          <li>Save a copy of your rounds with “Export backup” in Settings.</li>
          <li>Correct or delete any round in the app.</li>
          <li>Turn off location access in your device’s settings.</li>
          <li>Remove everything kept on a device by deleting the app or clearing the site’s data.</li>
        </List>
        <P>
          Depending on where you live, you may also have legal rights to see, correct, move or erase
          your information, to object to how it’s used, or to complain to your privacy regulator.
          {contactEmail && ' Email us to use them.'}
        </P>
      </Section>

      <Section title="Security">
        <P>
          Information travels to our server over an encrypted connection, and each account’s rounds
          can be read only by someone signed in to it. No system is perfectly secure.
        </P>
      </Section>

      <Section title="Children">
        <P>
          GolfTrax isn’t directed at children under 13, and we don’t knowingly collect their
          information.
        </P>
      </Section>

      <Section title="Changes">
        <P>
          If what GolfTrax does with your information changes, we’ll update this page and the date
          at the top.
        </P>
      </Section>

      <Section title="Help">
        <P>
          For anything else, see{' '}
          <Link className={LINK} to="/support">
            GolfTrax support
          </Link>
          .
        </P>
      </Section>

      {contactEmail && (
        <Section title="Contact">
          <P>
            {legalName && (
              <>
                {legalName}
                <br />
              </>
            )}
            <Email address={contactEmail} />
          </P>
        </Section>
      )}
    </LegalPage>
  )
}
