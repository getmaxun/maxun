'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    return queryInterface.sequelize.transaction(async (transaction) => {
      const tableInfo = await queryInterface.describeTable('robot', { transaction });

      if (!tableInfo.taskade_access_token) {
        await queryInterface.addColumn('robot', 'taskade_access_token', {
          type: Sequelize.TEXT,
          allowNull: true,
          comment: 'Encrypted Taskade personal access token'
        }, { transaction });
      }

      if (!tableInfo.taskade_project_id) {
        await queryInterface.addColumn('robot', 'taskade_project_id', {
          type: Sequelize.STRING,
          allowNull: true
        }, { transaction });
      }

      if (!tableInfo.taskade_project_name) {
        await queryInterface.addColumn('robot', 'taskade_project_name', {
          type: Sequelize.STRING,
          allowNull: true
        }, { transaction });
      }
    });
  },

  async down(queryInterface) {
    return queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.removeColumn('robot', 'taskade_project_name', { transaction });
      await queryInterface.removeColumn('robot', 'taskade_project_id', { transaction });
      await queryInterface.removeColumn('robot', 'taskade_access_token', { transaction });
    });
  }
};
