import React, { useRef } from 'react';
import { motion, useScroll, useTransform } from 'motion/react';
import { Link } from 'react-router-dom';
import { ArrowRight, CheckCircle2, PenTool, Code2, Rocket, Network, Server, Settings, ArrowRightLeft, Palette, FileText, Search, BarChart3, Mail, ShoppingCart, Languages, BookOpen, Calendar, RefreshCw, Star } from 'lucide-react';
import { FAQ } from '../components/FAQ';
import { PricingCTA } from '../components/PricingCTA';
import { SEO } from '../components/SEO';
import { getServiceSchema } from '../structuredData';
import { BUSINESS, SITE_URL } from '../config';
import { clientCases } from '../data/clients';

const ServiceCard: React.FC<{ service: any }> = ({ service }) => {
  const videoRef = useRef<HTMLVideoElement>(null);

  return (
    <div 
      className="relative group h-full"
      onMouseEnter={() => videoRef.current?.play().catch(() => {})}
      onMouseLeave={() => {
        if (videoRef.current) {
          videoRef.current.pause();
          videoRef.current.currentTime = 0;
        }
      }}
    >
      {/* Colored background */}
      <div className={`absolute inset-0 rounded-2xl transition-all duration-200 ease-out ${service.color} group-hover:-inset-2 -translate-x-3 translate-y-3 group-hover:translate-x-0 group-hover:translate-y-0 pointer-events-none`} />
      
      {/* White box */}
      <div className="relative bg-white rounded-2xl p-6 h-full flex flex-col">
        <h3 className="text-xl font-medium text-black mb-4">{service.name}</h3>
        
        <div className="w-full aspect-video bg-gray-100 rounded-lg overflow-hidden mb-4 relative">
          <video 
            ref={videoRef}
            muted 
            playsInline
            loop
            className="w-full h-full object-cover transition-all duration-200 group-hover:grayscale-0 grayscale"
          >
            <source src={service.video} type="video/mp4" />
          </video>
        </div>

        <p className="text-gray-600 mb-6 flex-grow">{service.desc}</p>
        
        <Link 
          to={service.link} 
          className="block w-full text-center bg-[#FF5B00] text-white py-3 rounded-lg font-medium hover:bg-[#e65200] transition-colors"
        >
          Les om tjenesten
        </Link>
      </div>
    </div>
  );
};

export const WebDevelopment = () => {
  const processRef = useRef<HTMLDivElement>(null);
  const { scrollYProgress } = useScroll({
    target: processRef,
    offset: ["start center", "end center"]
  });
  
  const line1Progress = useTransform(scrollYProgress, [0, 0.33], [0, 1]);
  const line2Progress = useTransform(scrollYProgress, [0.33, 0.66], [0, 1]);
  const line3Progress = useTransform(scrollYProgress, [0.66, 1], [0, 1]);
  const lineProgresses = [line1Progress, line2Progress, line3Progress];

  const partners = ['Svelstad', 'Swich', 'Mong Sushi', 'Superhero Invest', 'Værnes Bar', 'Arman V'];

  const caseStudies = [clientCases[2], clientCases[3], clientCases[4]];

  const webServices = [
    { title: 'Nettside utvikling', desc: 'Skreddersydde nettsider som konverterer – raskt, gunstig og med kvalitet som skiller seg ut.', icon: Code2 },
    { title: 'Nettside hosting', desc: 'Din nettside alltid live og sikker. Perfekt for e-handel og de som vil ha en «hands off» løsning.', icon: Server },
    { title: 'Opprettholdelse', desc: 'Oppdateringer og små endringer uten stort opplegg. Holder nettsiden din fersk og relevant.', icon: Settings },
    { title: 'Nettside migrasjon', desc: 'Sømløs overføring til ny hosting eller domene. Vi tar oss av alt – du fokuserer på driften.', icon: ArrowRightLeft },
    { title: 'Nettside redesign', desc: 'Gi eksisterende nettside nytt liv. Nye funksjoner i WordPress, Shopify eller Wix – uten å starte fra scratch.', icon: Palette },
    { title: 'Copywriting', desc: 'Tekst som selger og rangerer. Hvert ord er skrevet for å konvertere besøkende til kunder.', icon: FileText },
    { title: 'SEO / Google Maps ranking', desc: 'Topp-plassering på Google og Maps. Mer organisk trafikk fra lokale søk – flere kunder uten annonser.', icon: Search },
    { title: 'Nettside analystikk', desc: 'Se nøyaktig hvordan besøkende bruker nettsiden. Data som styrer beslutninger og øker salget.', icon: BarChart3 },
    { title: 'Email markedsføring', desc: 'Bygg en lojal kundebase. Samle e-poster og send kampanjer som konverterer – særlig viktig for nettbutikker.', icon: Mail },
    { title: 'Ecommerce', desc: 'Selg direkte på nettsiden. Kundekontoer, betaling og lager – alt du trenger for å skalere salget.', icon: ShoppingCart },
    { title: 'Multi-språklig', desc: 'Nå flerspråklige kunder. Perfekt for bedrifter som vil vokse utover det norske markedet.', icon: Languages },
    { title: 'Blog integrering', desc: 'Automatiske blogginnlegg som styrker SEO og posisjon. Bygg autoritet og dra mer organisk trafikk.', icon: BookOpen },
    { title: 'Booking og kontakt skjema', desc: 'La kunder bestille og sende henvendelser enkelt. Ideelt for tjenester som ikke trenger full e-handel.', icon: Calendar },
    { title: 'Business info sync', desc: 'Reviews, åpningstider og sosiale medier i sanntid. Øk tillit og konvertering med ekte social proof.', icon: RefreshCw },
  ];

  const processSteps = [
    { 
      title: 'Planlegging.', 
      description: 'Vi starter med å forstå dine mål, målgruppe og tekniske krav for å lage et omfattende veikart for prosjektet ditt. Dette sikrer at vi bygger nøyaktig det bedriften din trenger for å vokse.', 
      icon: <Network size={48} strokeWidth={1.5} className="text-[#FF5B00]" /> 
    },
    { 
      title: 'Design.', 
      description: 'Vårt designteam lager wireframes og prototyper, og sikrer en sømløs brukeropplevelse og en fantastisk visuell identitet. Vi fokuserer på konverteringsoptimaliserte layouter.', 
      icon: <PenTool size={48} strokeWidth={1.5} className="text-[#FF5B00]" /> 
    },
    { 
      title: 'Utvikling.', 
      description: 'Vi gir designene liv ved hjelp av moderne, skalerbare teknologier, og sikrer at nettsiden din er rask, sikker og responsiv. Ren kodearkitektur garanterer enkel vedlikehold.', 
      icon: <Code2 size={48} strokeWidth={1.5} className="text-[#FF5B00]" /> 
    },
    { 
      title: 'Lansering.', 
      description: 'Etter grundig testing på alle enheter og nettlesere, distribuerer vi nettstedet ditt og gir løpende støtte for å sikre at det fortsetter å prestere på sitt beste.', 
      icon: <Rocket size={48} strokeWidth={1.5} className="text-[#FF5B00]" /> 
    },
  ];

  const otherServices = [
    { 
      name: 'Sosiale Medier Marketing', 
      desc: 'Engasjer følgerne dine og få nye leads for din bedrift.', 
      link: '/services/social-media',
      color: 'bg-[#00C853]',
      video: '/media/social media video.mp4'
    },
    { 
      name: 'E-post Markedsføring', 
      desc: 'Konverter leads til lojale kunder med målrettede kampanjer.', 
      link: '/services/email-marketing',
      color: 'bg-[#FF00FF]',
      video: '/media/Email marketing video.mp4'
    },
    { 
      name: 'Innholdsproduksjon', 
      desc: 'Fang merkevaren din med fantastiske visuelle bilder.', 
      link: '/services/photo-video',
      color: 'bg-[#FFEA00]',
      video: '/media/video & bilde produksjon.mp4'
    },
  ];

  return (
    <div className="bg-[#050505] min-h-screen">
      <SEO
        title={`Nettsideutvikling – ${BUSINESS.shortName} | Profesjonelle nettsider Trondheim`}
        description="Vi bygger moderne, hurtige nettsider og webapplikasjoner for bedrifter i Trondheim. Responsivt design, SEO og skalerbar løsning."
        path="/services/web-development"
        structuredData={getServiceSchema('Nettsideutvikling', 'Profesjonell utvikling av nettsider og webapplikasjoner.', SITE_URL + '/services/web-development')}
      />
      {/* Hero Section - on mobile: 100dvh so partners/stats below fold */}
      <section className="relative overflow-hidden min-h-[100dvh] md:min-h-screen flex flex-col pt-20 md:pt-24">
        {/* Background Gradient */}
        <div className="absolute inset-0 bg-[#050505] pointer-events-none">
          <div className="absolute top-0 right-0 w-[800px] h-[800px] bg-[#FF5B00]/10 rounded-full blur-[120px] -translate-y-1/2 translate-x-1/3" />
        </div>
        
        {/* Mobile: compact layout; desktop: centered */}
        <div className="flex-grow flex flex-col justify-center min-h-0 max-w-7xl mx-auto w-full px-6 md:px-10 relative z-10 py-4 md:py-12">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 md:gap-12 lg:gap-20 items-start lg:items-center w-full">
            {/* Left Content - on mobile: header + services only */}
            <motion.div 
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.6 }}
              className="order-1 lg:order-1"
            >
              <div>
                <div className="inline-block px-4 py-2 rounded-full border border-white/10 bg-white/5 text-white/80 text-sm font-medium mb-4 md:mb-6 uppercase tracking-wider">
                  Nettside utvikling
                </div>
                <h1 className="text-4xl md:text-7xl lg:text-[80px] font-medium text-white mb-4 md:mb-6 tracking-tight leading-[1.05]">
                  Nettsider som konverterer –<br />
                  <span className="text-[#FF5B00] font-serif italic">mer trafikk, flere kunder</span>
                </h1>
                <p className="text-base md:text-xl lg:text-2xl text-white/60 font-light mb-6 md:mb-10 max-w-lg leading-relaxed">
                  Gjør klikk om til kunder. Oppdag hvorfor bedrifter stoler på oss med sin digitale reise og nettsideutvikling.
                </p>
              </div>
              {/* Desktop: CTA + social proof inline */}
              <div className="hidden lg:flex flex-col sm:flex-row gap-6 items-start sm:items-center">
                <Link to="/booking" className="w-full sm:w-auto bg-[#FF5B00] text-white px-8 py-4 rounded-full font-medium hover:bg-white hover:text-black transition-colors flex items-center justify-center gap-2 text-lg">
                  Book et møte <ArrowRight size={20} />
                </Link>
                <div className="flex items-center gap-4">
                  <div className="flex -space-x-3">
                    {[
                      { src: '/media/christopher.avif', alt: 'Christopher' },
                      { src: '/media/arman%20vestad.webp', alt: 'Arman' },
                      { src: '/media/ali.PNG', alt: 'Ali' },
                    ].map((img, i) => (
                      <div key={i} className="w-10 h-10 rounded-full border-2 border-[#050505] bg-gray-600 overflow-hidden">
                        <img src={img.src} alt={img.alt} className="w-full h-full object-cover" />
                      </div>
                    ))}
                  </div>
                  <div className="text-sm">
                    <div className="font-medium text-white">10+ Fornøyde Kunder</div>
                    <div className="text-[#FF5B00] text-xs font-medium">★ 5/5 Vurdering</div>
                  </div>
                </div>
              </div>
            </motion.div>

            {/* Right Video - on mobile: order 2, reduced height */}
            <motion.div 
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.6, delay: 0.2 }}
              className="order-2 lg:order-2 relative w-full aspect-video md:aspect-video max-h-[22vh] md:max-h-none rounded-2xl overflow-hidden border border-white/10 shadow-2xl bg-[#111] flex-shrink-0"
            >
              <video
                src="/media/website sevice animation.mp4"
                autoPlay
                muted
                loop
                playsInline
                className="w-full h-full object-cover"
              />
            </motion.div>

            {/* Mobile only: Social proof banner (below image) */}
            <div className="order-3 lg:hidden flex items-center justify-between gap-4 py-3 px-4 rounded-xl bg-black/40 border border-white/5 flex-shrink-0">
              <div className="flex -space-x-3">
                {[
                  { src: '/media/christopher.avif', alt: 'Christopher' },
                  { src: '/media/arman%20vestad.webp', alt: 'Arman' },
                  { src: '/media/ali.PNG', alt: 'Ali' },
                ].map((img, i) => (
                  <div key={i} className="w-9 h-9 rounded-full border-2 border-[#050505] bg-gray-600 overflow-hidden">
                    <img src={img.src} alt={img.alt} className="w-full h-full object-cover" />
                  </div>
                ))}
              </div>
              <div className="flex flex-col items-center">
                <div className="flex gap-0.5 text-[#FF5B00]">
                  {[...Array(5)].map((_, i) => (
                    <Star key={i} size={14} fill="#FF5B00" strokeWidth={0} />
                  ))}
                </div>
                <div className="font-semibold text-white text-sm whitespace-nowrap">10+ fornøyde kunder</div>
              </div>
              <div className="flex-shrink-0">
                <svg width="24" height="24" viewBox="0 0 256 262" aria-hidden="true">
                  <path fill="#4285F4" d="M255.9 133.5c0-10.7-.9-18.5-2.9-26.6H130.6v48.4h72.9c-1.5 12-9.6 30.2-27.5 42.3l-.3 1.6 38.7 30 2.7.3c25.1-23.2 39.8-57.3 39.8-96.3"/>
                  <path fill="#34A853" d="M130.6 261.1c35.2 0 64.8-11.6 86.4-31.6l-41.2-31.9c-11 7.7-25.9 13.1-45.2 13.1-34.5 0-63.7-23.2-74.1-55.2l-1.5.1-40.2 31.2-.5 1.4c21.5 42.7 65.7 72.9 116.3 72.9"/>
                  <path fill="#FBBC05" d="M56.5 155.5c-2.7-8-4.2-16.6-4.2-25.5s1.5-17.5 4.1-25.5l-.1-1.7-40.7-31.7-1.3.6C5.5 89.6 0 109.4 0 130c0 20.5 5.5 40.4 14.3 58.2l42.2-32.7"/>
                  <path fill="#EB4335" d="M130.6 49.3c24.4 0 40.8 10.5 50.2 19.3l36.7-35.8C195.3 11.6 165.8 0 130.6 0 80 0 35.8 30.2 14.3 71.8l42.1 32.7c10.5-32 39.6-55.2 74.2-55.2"/>
                </svg>
              </div>
            </div>

            {/* Mobile only: CTA below social proof */}
            <div className="order-4 lg:hidden">
              <Link to="/booking" className="w-full bg-[#FF5B00] text-white px-8 py-4 rounded-full font-medium hover:bg-white hover:text-black transition-colors flex items-center justify-center gap-2 text-lg">
                Book et møte <ArrowRight size={20} />
              </Link>
            </div>
          </div>
        </div>

        {/* Partners Scroll - hidden on mobile to keep hero 100vh */}
        <div className="hidden md:block w-full py-8 border-t border-white/5 bg-white/5 relative z-10 overflow-hidden">
          <div className="flex w-full opacity-50 grayscale">
            <div className="flex animate-marquee gap-8 md:gap-16 flex-shrink-0 items-center pr-8 md:pr-16">
              {[...partners, ...partners, ...partners].map((partner, i) => (
                <div key={`partner-1-${i}`} className="text-xl md:text-2xl font-bold text-white tracking-wider uppercase whitespace-nowrap">
                  {partner}
                </div>
              ))}
            </div>
            <div className="flex animate-marquee gap-8 md:gap-16 flex-shrink-0 items-center pr-8 md:pr-16" aria-hidden="true">
              {[...partners, ...partners, ...partners].map((partner, i) => (
                <div key={`partner-2-${i}`} className="text-xl md:text-2xl font-bold text-white tracking-wider uppercase whitespace-nowrap">
                  {partner}
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Case Studies */}
      <section className="py-16 md:py-24 max-w-7xl mx-auto px-6 md:px-10">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          className="mb-12 md:mb-16 flex flex-col sm:flex-row sm:items-end justify-between gap-6"
        >
          <div className="text-left">
            <h2 className="text-[#FF5B00] text-3xl md:text-5xl font-serif italic font-bold mb-2">resultater</h2>
            <h3 className="text-3xl md:text-4xl lg:text-5xl font-medium text-white mb-4">Case Studies</h3>
            <p className="text-lg md:text-xl text-white/60 font-light max-w-2xl">Se hvordan vi har hjulpet bedrifter med å transformere sin digitale tilstedeværelse.</p>
          </div>
          <Link to="/clients" className="w-full sm:w-auto inline-flex items-center justify-center px-8 py-3 rounded-full border border-white/20 text-white hover:bg-white/10 transition-colors whitespace-nowrap">
            Se alle
          </Link>
        </motion.div>
        
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-8">
          {caseStudies.map((study, i) => (
            <motion.div
              key={i}
              initial={{ opacity: 0, y: 20 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ delay: i * 0.1 }}
            >
            <Link to={`/clients#${study.slug}`} className="group block">
              <div className="aspect-[4/3] rounded-2xl overflow-hidden mb-6 relative">
                <div className="absolute inset-0 bg-black/20 group-hover:bg-transparent transition-colors z-10" />
                <img 
                  src={study.image} 
                  alt={study.businessName} 
                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500"
                />
              </div>
              <div className="text-sm text-[#FF5B00] mb-2">{study.benefit}</div>
              <h3 className="text-2xl font-medium text-white group-hover:text-[#FF5B00] transition-colors flex items-center justify-between">
                {study.businessName}
                <ArrowRight className="opacity-0 -translate-x-4 group-hover:opacity-100 group-hover:translate-x-0 transition-all" />
              </h3>
            </Link>
            </motion.div>
          ))}
        </div>
      </section>

      {/* Features: Ecom, WordPress/Shopify, Responsive */}
      <section className="py-16 md:py-24 bg-[#050505]">
        <div className="max-w-7xl mx-auto px-6 md:px-10">
          <div className="space-y-20 md:space-y-28">
            {[
              {
                title: 'Ecom Vennlig design',
                description: 'Hvis du trenger å selge noe gjennom din nettside har vi deg dekt. Fra intuitiv navigasjon til sikre betalingsterminaler, hver funksjon er laget for å forbedre handleopplevelsen og øke salget.',
                image: '/media/a-photo-of-a-tablet-screen-displaying-social-media-op-pvWF6RbO71rHRJFINhw-WDNK0dcQQL6EbuWshLeu-A.webp',
              },
              {
                title: 'WordPress Og Shopify',
                description: 'Enten du trenger fleksibiliteten og tilpasningen til WordPress eller de strømlinjeformede e-handelsmulighetene til Shopify, leverer vi nettsteder som fungerer for din bedrift. Administrer innholdet ditt, spor salg og vekst med plattformer bygget for suksess.',
                image: '/media/Design-uten-navn4.webp',
              },
              {
                title: 'Responsiv nettside designs',
                description: 'Kundene dine surfer på telefoner, nettbrett og stasjonære datamaskiner. Vi sikrer at nettsiden din ser fantastisk ut og fungerer perfekt på alle enheter, slik at du aldri går glipp av en sjanse til å komme i kontakt med publikummet ditt.',
                image: '/media/Design-uten-navn6.webp',
              },
            ].map((item, i) => (
              <motion.div
                key={i}
                initial={{ opacity: 0, y: 20 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true }}
                transition={{ delay: i * 0.1 }}
                className={`flex flex-col md:flex-row items-center gap-8 md:gap-16 ${i % 2 === 1 ? 'md:flex-row-reverse' : ''}`}
              >
                <div className="w-full md:w-1/2 text-center md:text-left">
                  <h2 className="text-3xl md:text-4xl lg:text-5xl font-medium text-white mb-4 md:mb-6 tracking-tight">
                    {item.title}
                  </h2>
                  <p className="text-base md:text-lg text-white/60 font-light leading-relaxed">
                    {item.description}
                  </p>
                </div>
                <div className="w-full md:w-1/2">
                  <div className="rounded-2xl overflow-hidden border border-white/10 shadow-2xl">
                    <img
                      src={item.image}
                      alt={item.title}
                      className="w-full h-full object-cover"
                    />
                  </div>
                </div>
              </motion.div>
            ))}
          </div>
        </div>
      </section>

      {/* Våre tjenester - 14 services grid */}
      <section className="py-16 md:py-24 bg-[#050505]">
        <div className="max-w-7xl mx-auto px-6 md:px-10">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            className="mb-12 md:mb-16"
          >
            <h2 className="text-3xl md:text-4xl lg:text-5xl font-medium text-white mb-2 tracking-tight">Våre tjenester</h2>
            <p className="text-lg md:text-xl text-white/60 font-light">14 tjenester</p>
          </motion.div>

          {/* Desktop: 4-column grid with dividers */}
          <div className="hidden md:grid md:grid-cols-4 border-t border-l border-white/10">
            {webServices.map((s, i) => {
              const Icon = s.icon;
              return (
                <motion.div
                  key={i}
                  initial={{ opacity: 0, y: 20 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true }}
                  transition={{ delay: Math.floor(i / 4) * 0.05 + (i % 4) * 0.03 }}
                  className="p-6 md:p-8 border-b border-r border-white/10 group hover:bg-white/5 transition-colors"
                >
                  <div className="flex items-center gap-3 mb-3">
                    <div className="flex-shrink-0 w-10 h-10 rounded-lg bg-white/5 flex items-center justify-center group-hover:bg-[#FF5B00]/20 transition-colors">
                      <Icon size={20} className="text-white/60 group-hover:text-[#FF5B00] transition-colors" strokeWidth={1.5} />
                    </div>
                    <h3 className="text-lg font-medium text-white">{s.title}</h3>
                  </div>
                  <p className="text-sm text-white/60 font-light leading-relaxed w-full">{s.desc}</p>
                </motion.div>
              );
            })}
          </div>

          {/* Mobile: scroll wheel - 1 item at a time */}
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            className="md:hidden overflow-x-auto snap-x snap-mandatory scroll-smooth -mx-6 px-6 pb-4"
          >
            <div className="flex gap-4" style={{ width: 'max-content' }}>
              {webServices.map((s, i) => {
                const Icon = s.icon;
                return (
                  <div
                    key={i}
                    className="w-[calc(100vw-3rem)] flex-shrink-0 snap-center p-6 rounded-2xl border border-white/10 bg-white/5"
                  >
                    <div className="flex items-center gap-3 mb-3">
                      <div className="flex-shrink-0 w-12 h-12 rounded-lg bg-[#FF5B00]/20 flex items-center justify-center">
                        <Icon size={24} className="text-[#FF5B00]" strokeWidth={1.5} />
                      </div>
                      <h3 className="text-xl font-medium text-white">{s.title}</h3>
                    </div>
                    <p className="text-sm text-white/60 font-light leading-relaxed w-full">{s.desc}</p>
                  </div>
                );
              })}
            </div>
          </motion.div>
        </div>
      </section>

      {/* 3-Step Process */}
      <section ref={processRef} className="py-16 md:py-24 bg-[#050505] relative overflow-hidden">
        <div className="max-w-7xl mx-auto px-6 md:px-10">
          <div className="text-center mb-16">
            <h2 className="text-white font-bold tracking-widest uppercase text-sm mb-4">VÅR PROSESS</h2>
            
            {/* Summarized Icons Row */}
            <div className="grid grid-cols-2 sm:grid-cols-4 md:flex md:justify-center items-center gap-8 md:gap-24 mt-12 mb-16 md:mb-24">
              {processSteps.map((step, i) => (
                <div key={`summary-${i}`} className="flex flex-col items-center gap-4 text-center">
                  <div className="text-[#FF5B00]">
                    {React.cloneElement(step.icon as React.ReactElement, { size: 32 })}
                  </div>
                  <span className="text-white/80 text-sm font-medium">{step.title.replace('.', '')}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="relative max-w-5xl mx-auto">
            <div className="space-y-20 md:space-y-32">
              {processSteps.map((step, i) => (
                <div key={i} className={`relative flex flex-col md:flex-row items-center gap-8 md:gap-24 ${i % 2 === 0 ? '' : 'md:flex-row-reverse'}`}>
                  
                  {/* Text Content */}
                  <div className="w-full md:w-1/2 text-center md:text-left">
                    <h3 className="text-3xl md:text-4xl lg:text-5xl font-bold text-white mb-4 md:mb-6">{step.title}</h3>
                    <p className="text-base md:text-lg lg:text-xl text-white/60 font-light leading-relaxed">
                      {step.description}
                    </p>
                  </div>

                  {/* Icon Graphic */}
                  <div className="w-full md:w-1/2 flex justify-center relative">
                    <div className="relative z-10">
                      {step.icon}
                    </div>
                  </div>

                  {/* Connecting Lines (Desktop only) */}
                  {i < processSteps.length - 1 && (
                    <div className="hidden md:block absolute top-[100%] left-0 right-0 h-32 pointer-events-none z-0">
                      <svg className="w-full h-full" preserveAspectRatio="none" viewBox="0 0 100 100">
                        <defs>
                          <linearGradient id={`process-line-gradient-${i}`} x1="0" y1="0" x2="0" y2="100" gradientUnits="userSpaceOnUse">
                            <stop offset="0%" stopColor="rgba(255,91,0,0.1)" />
                            <stop offset="100%" stopColor="rgba(255,91,0,0.8)" />
                          </linearGradient>
                        </defs>
                        {i % 2 === 0 ? (
                          // Line from left to right (rigid square)
                          <motion.path 
                            d="M 25 0 L 25 50 L 75 50 L 75 100" 
                            stroke={`url(#process-line-gradient-${i})`}
                            strokeWidth="2" 
                            fill="none" 
                            style={{ pathLength: lineProgresses[i] }}
                          />
                        ) : (
                          // Line from right to left (rigid square)
                          <motion.path 
                            d="M 75 0 L 75 50 L 25 50 L 25 100" 
                            stroke={`url(#process-line-gradient-${i})`}
                            strokeWidth="2" 
                            fill="none" 
                            style={{ pathLength: lineProgresses[i] }}
                          />
                        )}
                      </svg>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Pricing CTA */}
      <PricingCTA serviceName="Nettsideutvikling" />

      {/* Other Services */}
      <section className="py-16 md:py-32 relative overflow-hidden">
        {/* Floating balls background */}
        <div className="absolute inset-0 pointer-events-none">
           <div className="absolute top-[10%] left-[-10%] w-[400px] md:w-[550px] h-[400px] md:h-[550px] bg-[#FF5B00] rounded-full blur-[100px] md:blur-[130px] opacity-20" />
           <div className="absolute bottom-[-10%] right-[-10%] w-[500px] md:w-[650px] h-[500px] md:h-[650px] bg-[#FF5B00] rounded-full blur-[100px] md:blur-[130px] opacity-20" />
        </div>

        <div className="max-w-7xl mx-auto px-6 md:px-10 relative z-10">
          <div className="mb-12 md:mb-16 text-center">
            <h2 className="text-3xl md:text-4xl lg:text-5xl font-medium text-white mb-4">Voks din bedrift</h2>
            <p className="text-lg md:text-xl text-white/60 font-light">Les om våre andre tjenester</p>
          </div>
          
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-8 md:gap-12">
            {otherServices.map((service, i) => (
              <ServiceCard key={i} service={service} />
            ))}
          </div>
        </div>
      </section>

      {/* FAQ */}
      <FAQ />
    </div>
  );
};
