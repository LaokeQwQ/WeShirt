import { ActionSheet, Button, Cell, CellGroup, Dialog, Field, Icon, NavBar, Picker, Popup, PullRefresh, Stepper, Switch, Tabbar, TabbarItem } from 'vant'
import 'vant/es/action-sheet/style/index.mjs'
import 'vant/es/button/style/index.mjs'
import 'vant/es/cell/style/index.mjs'
import 'vant/es/cell-group/style/index.mjs'
import 'vant/es/dialog/style/index.mjs'
import 'vant/es/field/style/index.mjs'
import 'vant/es/icon/style/index.mjs'
import 'vant/es/image-preview/style/index.mjs'
import 'vant/es/nav-bar/style/index.mjs'
import 'vant/es/notify/style/index.mjs'
import 'vant/es/picker/style/index.mjs'
import 'vant/es/popup/style/index.mjs'
import 'vant/es/pull-refresh/style/index.mjs'
import 'vant/es/stepper/style/index.mjs'
import 'vant/es/switch/style/index.mjs'
import 'vant/es/tabbar/style/index.mjs'
import 'vant/es/tabbar-item/style/index.mjs'
import 'vant/es/toast/style/index.mjs'

const components = [ActionSheet, Button, Cell, CellGroup, Dialog, Field, Icon, NavBar, Picker, Popup, PullRefresh, Stepper, Switch, Tabbar, TabbarItem]

export default {
  install(app) {
    for (const component of components) app.use(component)
  },
}
