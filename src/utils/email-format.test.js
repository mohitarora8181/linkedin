const test = require('node:test');
const assert = require('node:assert/strict');
const { emailBodyToHtml, formatEmailBody, formatStructuredEmail } = require('./email-format');

test('formats greeting, paragraphs, and signature cleanly', () => {
    const input = 'Hi John,\nI came across your opening.\n\nWith 1 year of experience in Node.js, I would love to contribute.\n\nBest regards,\nAlice Smith';
    const output = formatEmailBody(input);

    const expected = 'Hi John,\n\nI came across your opening.\n\nWith 1 year of experience in Node.js, I would love to contribute.\n\nBest regards,\nAlice Smith';
    assert.equal(output, expected);
});

test('fixes concatenated greeting and concatenated sign-off', () => {
    const input = 'Hi John, I came across your post about hiring.\n\nI have 1 year of experience.\n\nBest regards, Alice Smith';
    const output = formatEmailBody(input);

    const expected = 'Hi John,\n\nI came across your post about hiring.\n\nI have 1 year of experience.\n\nBest regards,\nAlice Smith';
    assert.equal(output, expected);
});

test('strips markdown asterisks and leading Subject header', () => {
    const input = 'Subject: Application for Developer\n\n**Hello Team,**\n\nI am writing to express my interest in **Backend Engineering**.\n\nBest regards,\nJohn';
    const output = formatEmailBody(input);

    const expected = 'Hello Team,\n\nI am writing to express my interest in Backend Engineering.\n\nBest regards,\nJohn';
    assert.equal(output, expected);
});

test('formats dedicated structured email_parts deterministically and includes public resume URL', () => {
    const output = formatStructuredEmail({
        salutation: 'Hi Tamer',
        intro: 'I saw your post about hiring at KBC Technologies.',
        paragraphs: ['I have 1+ year of hands-on software engineering experience.'],
        closing: 'I would appreciate being considered for any suitable junior or upcoming openings.',
        references: ['Portfolio: https://mohit8181.me'],
        signature: {
            signoff: 'Best regards',
            name: 'Mohit Arora',
            designation: 'Software Development Engineer I',
            contact: '+91 9667067062 | mohitarora00777@gmail.com'
        }
    }, {
        publicResumeUrl: 'https://linkerin.toopsy.app/user/public/abc'
    });

    assert.equal(
        output,
        [
            'Hi Tamer,',
            'I saw your post about hiring at KBC Technologies.',
            'I have 1+ year of hands-on software engineering experience.',
            'I would appreciate being considered for any suitable junior or upcoming openings.',
            'Resume: https://linkerin.toopsy.app/user/public/abc\nPortfolio: https://mohit8181.me',
            'Best regards,\nMohit Arora\nSoftware Development Engineer I\n+91 9667067062 | mohitarora00777@gmail.com'
        ].join('\n\n')
    );

    const html = emailBodyToHtml(output);
    assert.match(html, /<p style="margin:0 0 14px 0;line-height:1\.55;">Hi Tamer,<\/p>/);
    assert.match(html, /<a href="https:\/\/linkerin\.toopsy\.app\/user\/public\/abc"/);
    assert.match(html, /<a href="mailto:mohitarora00777@gmail\.com"/);
    assert.match(html, /Best regards,<br>Mohit Arora<br>Software Development Engineer I<br>/);
});
