# Email sender DNS

Owner-attended. The check only reads DNS. Nobody changes records from the hub, and the check does not call the mail provider.

1. Open Superadmin, then System safety, then the E-post card.
2. Press Sjekk DNS for the real sending domain. Leave the field as the domain you send from. The From address the check uses is kunder@ that domain.
3. Read the four lines: SPF, DKIM, DMARC, and Justering (alignment). Each line is pass, warn, or fail, with a short detail.
4. When a line is not pass, the owner changes the record at the DNS host:
   - SPF: a TXT record on the domain, starting with v=spf1, containing include:spf.brevo.com. Do not publish +all or ?all.
   - DKIM: a CNAME or TXT at brevo1._domainkey and at brevo2._domainkey. One of the two is only a warning; neither is a failure.
   - DMARC: a TXT record at _dmarc, starting with v=DMARC1, with p=quarantine or p=reject. p=none is a warning. No record is a failure.
   - Alignment: the From domain must be the checked domain, or a subdomain of it. A subdomain From together with aspf=s or adkim=s is a warning.
5. Press Sjekk DNS again after the DNS host has published the change.
6. Record the counts only: how many lines are pass, how many are warn, and how many are fail. Do not record message contents or recipient addresses.

Warmup on the same card is a count for a site that sends from its own domain (day and cap). It does not send mail.
