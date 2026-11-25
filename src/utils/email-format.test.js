const test = require('node:test');
const assert = require('node:assert/strict');
const { formatEmailBody } = require('./email-format');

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
