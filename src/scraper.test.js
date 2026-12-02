const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeScrapedPost } = require('./scraper');

test('preserves classic LinkedIn post DOM extraction when present', () => {
    const result = normalizeScrapedPost({
        classic: {
            author: { icon: 'https://cdn.example/icon.jpg', name: 'Jane Doe', href: 'https://www.linkedin.com/in/janedoe' },
            content: 'We are hiring a backend engineer. Email jobs@example.com.',
            totalLikes: '42',
            mentions: [{ url: 'https://www.linkedin.com/redir/redirect', content: 'jobs@example.com' }],
            comments: [{ author: 'Alex', content: 'Interested', url: 'https://www.linkedin.com/in/alex' }]
        },
        jsonLdTexts: [],
        meta: {},
        mainText: '',
        bodyText: '',
        mainLinks: []
    });

    assert.equal(result.author.name, 'Jane Doe');
    assert.equal(result.content, 'We are hiring a backend engineer. Email jobs@example.com.');
    assert.equal(result.totalLikes, '42');
    assert.equal(result.comments.length, 1);
});

test('extracts LinkedIn SDUI guest post when classic card selectors are absent', () => {
    const sduiBodyText = 'Sign in to view more content Create your free account or sign in to continue your search Sign in with email By continuing, you agree to LinkedIn’s User Agreement, Privacy Policy, and Cookie Policy. New to LinkedIn? Join now 0 notifications Skip to main contentSkip to sidebarSkip to primary contentSkip to asideSkip to footer Top Content People Learning Jobs Games Join nowSign in Suraj Kumar’s Post Feed post Suraj Kumar 3w • Hello Connections, We have opened a new position for Java Developer Type of Job: Permanent Job Tittle :- Java Developer 👨‍🎓Education: B.Tech /B.E 📍 Location : Bangalore Hybrid(3 days office in Bengaluru). 📅Notice Period : Immediate only EXP - 2 yr to 3 yr Package: 18 lpa (depending on candidates experience and interview) Required Skills & Qualifications 2–3 years of hands-on experience in Java development. Strong knowledge of Core Java and OOP concepts. Experience with Spring Boot and REST APIs. Hands-on experience with SQL and databases. Good understanding of microservices architecture. Mandatory: Prior experience in the Payments domain. Share ur Cv -hr@gurujiassociate.com( 8920253905) 32 2 4  32 reactions Add a comment... Ujjwal Khanna 3w Cfbr KamalD . 3w Interested See more comments To view or add a comment, sign in Suraj Kumar 6,790 followers 409 Posts FollowView profile';

    const result = normalizeScrapedPost({
        classic: {
            author: { icon: null, name: null, href: null },
            content: null,
            totalLikes: null,
            mentions: [],
            comments: []
        },
        jsonLdTexts: [],
        meta: {
            title: 'Hello Connections, We have opened a new position for Java De | LinkedIn'
        },
        mainText: sduiBodyText,
        bodyText: sduiBodyText,
        mainLinks: [
            { href: 'https://www.linkedin.com/in/suraj-kumar-38b89a225?trk=public_post', content: 'Suraj Kumar' }
        ]
    });

    assert.equal(result.author.name, 'Suraj Kumar');
    assert.equal(result.author.href, 'https://www.linkedin.com/in/suraj-kumar-38b89a225');
    assert.equal(result.totalLikes, '32');
    assert.match(result.content, /^Hello Connections, We have opened a new position for Java Developer/);
    assert.match(result.content, /Share ur Cv -hr@gurujiassociate\.com\( 8920253905\)$/);
    assert.doesNotMatch(result.content, /32 reactions|Add a comment|Skip to main content/);
});

test('extracts LinkedIn post from JSON-LD SocialMediaPosting when classic selectors fail', () => {
    const ldJson = JSON.stringify({
        '@context': 'http://schema.org',
        '@type': 'SocialMediaPosting',
        articleBody: 'Hiring Node.js engineers. Send resume to hr@example.com',
        author: { name: 'Recruiter Name', url: 'https://www.linkedin.com/in/recruiter?trk=1' },
        interactionStatistic: { interactionType: 'http://schema.org/LikeAction', userInteractionCount: 15 },
        comment: [{ author: { name: 'Commenter' }, text: 'CFBR' }]
    });

    const result = normalizeScrapedPost({
        classic: { author: {}, content: null, totalLikes: null, mentions: [], comments: [] },
        jsonLdTexts: [ldJson],
        meta: {},
        mainText: '',
        bodyText: '',
        mainLinks: []
    });

    assert.equal(result.author.name, 'Recruiter Name');
    assert.equal(result.author.href, 'https://www.linkedin.com/in/recruiter');
    assert.equal(result.content, 'Hiring Node.js engineers. Send resume to hr@example.com');
    assert.equal(result.totalLikes, '15');
    assert.equal(result.comments.length, 1);
});
