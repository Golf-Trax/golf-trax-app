/** `/support`: the page Apple requires a listing to link to, and the apps' help. */
import { Link } from 'react-router-dom'
import { Email, LegalPage, LINK, List, P, Section } from './LegalPage'
import { publicFacts, PUBLISHER, type Publisher } from './publisher'

export function SupportPage({ publisher = PUBLISHER }: { publisher?: Publisher }) {
  const { legalName, contactEmail } = publicFacts(publisher)

  return (
    <LegalPage title="GolfTrax support">
      <P>
        Help with the GolfTrax website, phone apps and watch apps.
        {legalName && ` GolfTrax is published by ${legalName}.`}
      </P>

      {contactEmail && (
        <Section title="Contact us">
          <P>
            Email <Email address={contactEmail} />. Tell us what you were doing, what happened, and
            which phone and watch you have. Never send us a sign-in code.
          </P>
        </Section>
      )}

      <Section title="Are my scores safe with no signal?">
        <P>
          Yes. Scores are saved on your phone or watch as you enter them, and you don’t need a
          signal or an account to play a round. If you’re signed in, finished rounds sync the next
          time GolfTrax is open and online.
        </P>
      </Section>

      <Section title="My watch’s scores aren’t on my phone">
        <P>
          They’re saved on the watch until your phone has them. Bring the two together with Bluetooth
          on, then open GolfTrax on both. Don’t remove the watch app before the scores arrive, or
          they’ll be lost.
        </P>
      </Section>

      <Section title="My phone and watch show different scores">
        <P>
          If each recorded something different for the same hole, GolfTrax keeps both and asks you.
          On the phone, open the round and look for a yellow box such as “Hole 7 score: Watch said 5,
          phone said 4”. Tap the one that’s right.
        </P>
      </Section>

      <Section title="My sign-in email hasn’t arrived">
        <List>
          <li>Wait a minute or two, then look in your spam or junk folder.</li>
          <li>Check that you typed your email address correctly.</li>
          <li>
            Ask for a new one. Use the newest email, because older ones may stop working. If you’re
            told there were too many attempts, wait a few minutes.
          </li>
        </List>
        <P>You can keep scoring without signing in.</P>
      </Section>

      <Section title="How do I move my rounds to a new phone?">
        <P>
          Sign in with the same email on both phones, and your finished rounds will sync. Without an
          account, use Export backup in Settings on the old phone, then import that file on the new
          one.
        </P>
      </Section>

      <Section title="How do I delete my account?">
        <P>
          In the app, open Settings, then tap <strong>Delete account</strong>. You can also{' '}
          <Link className={LINK} to="/delete-account">
            delete it on the web
          </Link>
          . That page lists what is deleted and what is kept.
        </P>
      </Section>

      <Section title="Privacy">
        <P>
          Our{' '}
          <Link className={LINK} to="/privacy">
            privacy policy
          </Link>{' '}
          says what we store and why.
        </P>
      </Section>
    </LegalPage>
  )
}
