import { Extension } from '@tiptap/core'

export const FontFamily = Extension.create({
  name: 'fontFamily',
  addGlobalAttributes() {
    return [{
      types: ['textStyle'],
      attributes: {
        fontFamily: {
          default: null,
          parseHTML: element => element.style.fontFamily || null,
          renderHTML: attributes => attributes.fontFamily
            ? { style: `font-family: ${attributes.fontFamily}` }
            : {},
        },
      },
    }]
  }
})
