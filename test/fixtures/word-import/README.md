Synthetic fixtures for Word import tests; no customer documents or personal data.
Both files contain Chinese paragraphs and a two-column packaging table.
They can be regenerated on macOS (the tests themselves need only Node.js):

```sh
textutil -convert doc -output packaging.doc source.html
textutil -convert docx -output packaging.docx source.html
```
