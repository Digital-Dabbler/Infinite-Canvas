// 内置修复预设按数组顺序显示在「通用重绘修复」之后。
// prompt 是两种修复共用的原文，也可改用 local 和 tiles 分别提供两种提示词。
window.repairPromptPresets = [
    {
        name: {zh:'Playrix 休闲卡通游戏风格', en:'Playrix casual cartoon game style'},
        description: {zh:'柔和天光、短软阴影与干净的哑光质感', en:'Diffuse light, short soft shadows and a clean matte finish'},
        prompt:`重绘图片，改为Playrix休闲卡通游戏美术风格。
柔和漫射天光，无明确的主光方向与投影方向。羽化弥散软阴影，阴影短且软、贴近物体底部与接触面。微弱哑光高光，亮部柔和不过曝，体积感靠平缓柔和的明暗渐变表现。无噪干净渲染。`
    }
];
