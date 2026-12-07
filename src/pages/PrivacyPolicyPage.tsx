import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Mail, ShieldCheck } from 'lucide-react';

const CONTACT_EMAIL = 'dailyaura76@gmail.com';
const LAST_UPDATED = 'December 6, 2026';

/**
 * Public Privacy Policy page (/privacy), accessible without signing in.
 */
export function PrivacyPolicyPage() {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Privacy Policy - Global Ties';
    return () => {
      document.title = previousTitle || 'Global Ties';
    };
  }, []);

  return (
    <div className="min-h-screen bg-page text-ink flex flex-col">
      <header className="bg-white border-b border-border">
        <div className="mx-auto max-w-3xl px-6 py-4 flex items-center justify-between gap-4">
          <Link
            to="/"
            className="inline-flex items-center gap-2.5 text-sm font-semibold text-ink hover:text-primary transition-colors"
          >
            <img
              src="/logo.png"
              alt="Global Ties"
              className="h-9 w-auto object-contain"
            />
            <span>Global Ties</span>
          </Link>

          <Link
            to="/"
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-white px-3 py-1.5 text-xs font-medium text-ink hover:bg-slate-50 hover:text-primary transition-colors"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Back to Sign In</span>
          </Link>
        </div>
      </header>

      <main className="flex-1 mx-auto w-full max-w-3xl px-6 py-10">
        <article className="bg-white border border-border rounded-2xl shadow-xs p-6 sm:p-10 space-y-8">
          <div className="space-y-3">
            <div className="inline-flex items-center gap-1.5 text-xs font-medium text-primary">
              <ShieldCheck className="h-4 w-4 text-secondary" aria-hidden="true" />
              <span>Internal Office Workspace Policy</span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-ink">
              Privacy Policy - Global Ties
            </h1>
            <p className="text-xs text-muted">
              Last updated: {LAST_UPDATED}
            </p>
            <div
              aria-hidden="true"
              className="h-0.5 w-28 rounded-full bg-gradient-to-r from-primary via-secondary to-accent"
            />
          </div>

          <div className="space-y-6 text-sm text-slate-700 leading-relaxed">
            <section className="space-y-2">
              <h2 className="text-base font-semibold text-ink">
                1. Information the App Stores
              </h2>
              <p>
                This application stores client details, client documents, service records, ledger entries, and portal login records that are entered by Global Ties staff members during normal office work.
              </p>
            </section>

            <section className="space-y-2">
              <h2 className="text-base font-semibold text-ink">
                2. Why This Information Is Used
              </h2>
              <p>
                All stored information is used strictly for internal office record keeping, managing client cases, and helping authorized staff track client services and documents.
              </p>
            </section>

            <section className="space-y-2">
              <h2 className="text-base font-semibold text-ink">
                3. Google Sign-In
              </h2>
              <p>
                Google Sign-In is used only to verify the identity of Global Ties staff members when logging into the workspace. We only check your Google account email and basic profile details to confirm you are an approved staff user.
              </p>
            </section>

            <section className="space-y-2">
              <h2 className="text-base font-semibold text-ink">
                4. Google Drive
              </h2>
              <p>
                Google Drive is used only to store and access client files that staff members choose to upload through this application. The app does not browse or read your unrelated personal Drive files.
              </p>
            </section>

            <section className="space-y-2">
              <h2 className="text-base font-semibold text-ink">
                5. No Selling or Sharing of Data
              </h2>
              <p>
                No client or staff data is ever sold, rented, or shared with advertisers or outside third parties. Data is kept private to the Global Ties office workspace.
              </p>
            </section>

            <section className="space-y-2">
              <h2 className="text-base font-semibold text-ink">
                6. Access Is Limited to Authorized Staff
              </h2>
              <p>
                Access to the portal is closed to the public and limited strictly to invited, active Global Ties staff accounts. Each staff member can only view or edit records permitted by their assigned office role.
              </p>
            </section>

            <section className="space-y-2">
              <h2 className="text-base font-semibold text-ink">
                7. Contact Us
              </h2>
              <p>
                If you have any questions about this Privacy Policy or how office records are handled, please contact us at{' '}
                <a
                  href={`mailto:${CONTACT_EMAIL}`}
                  className="inline-flex items-center gap-1 font-medium text-primary hover:text-primary-hover underline underline-offset-2"
                >
                  <Mail className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{CONTACT_EMAIL}</span>
                </a>
                .
              </p>
            </section>
          </div>
        </article>
      </main>

      <footer className="py-6 text-center text-xs text-muted">
        Global Ties (Private) Limited &bull; Last updated {LAST_UPDATED}
      </footer>
    </div>
  );
}
